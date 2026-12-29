import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, useApp, useInput, useStdout } from 'ink';
import type { Paths } from '../paths.js';
import { forceStopFallback, pidAlive, readDaemonLock } from '../daemon/index.js';
import { progressView,progressSummary } from '../progress.js';
import type { EventRow, GapAssessmentRow, GoalRow, ReviewFindingRow, ReviewPassRow, RunRow, SymphonyStore, TaskRow } from '../store/index.js';
import { fmtCost, fmtDuration, fmtTime, squash } from '../util.js';

export type StopAction = 'pause' | 'wrap_up' | 'force_stop';

const stopOptions: Array<{ action: StopAction; label: string }> = [
  { action: 'pause', label: 'Pause at next boundary' },
  { action: 'wrap_up', label: 'Wrap up now' },
  { action: 'force_stop', label: 'Force stop daemon immediately' },
];

function live(run?: RunRow): boolean {
  return !!run && !run.ended_at && ['starting', 'running'].includes(run.status);
}

function quitLabel(store: SymphonyStore, run: RunRow, paths: Paths): string {
  const control = store.quitControl(run.id);
  const action = control?.action === 'stop' ? 'pause' : control?.action;
  const option = stopOptions.find(o => o.action === action);
  if (option && control) {
    if (live(run)) {
      if (action === 'force_stop' && run.pid && readDaemonLock(paths)?.runId === run.id && !pidAlive(run.pid))
        return 'Force stop · daemon exited before cleanup';
      return option.label + (control.status === 'pending' ? ' · queued' : ' · active');
    }
    if (control.status === 'done' && ['paused', 'stopped'].includes(run.status)) return option.label + ' · complete';
  }
  if (live(run) && run.pause_at_task) return 'Pause before ' + run.pause_at_task + ' · active';
  return '';
}

export interface AppProps {
  store: SymphonyStore;
  paths: Paths;
  /** Pin an explicit snapshot. Normal attaches follow the current daemon. */
  runId?: string;
  taskSet?: string;
  /** Called when the user detaches (q / Ctrl-C). The daemon is never stopped by detach. */
  onDetach?: (runId?: string) => void;
  /** Called when a stop-menu action is chosen; defaults to enqueuing control_queue. */
  onStop?: (action: StopAction, runId: string | undefined) => void;
  pollMs?: number;
  /** Optional initial snapshot (useful for tests / read-only attach to a completed run). */
  initial?: {
    run?: RunRow;
    tasks?: TaskRow[];
    events?: EventRow[];
    goals?: GoalRow[];
    reviewPasses?: ReviewPassRow[];
    openFindings?: ReviewFindingRow[];
    latestAssessment?: GapAssessmentRow;
  };
}

const FILTERS = ['all', 'progress', 'text', 'tool', 'error'] as const;

function statusGlyph(status: string): string {
  switch (status) {
    case 'done':
    case 'accepted': return '✓';
    case 'running': return '▶●';
    case 'verifying': return '▶';
    case 'advising': return '◆';
    case 'finalizing': return '◉';
    case 'blocked':
    case 'failed': return '✗';
    case 'superseded': return '⊘';
    default: return '○';
  }
}

function goalGlyph(status: string): string {
  switch (status) {
    case 'met': return '✓';
    case 'partial': return '◐';
    case 'blocked': return '✗';
    case 'deferred': return '⊘';
    default: return '○';
  }
}

function summarizeLatestReview(passes: ReviewPassRow[], kind: 'code_review' | 'art_pass'): string {
  const p = [...passes].reverse().find((x) => x.pass_kind === kind);
  if (!p) return 'none';
  if (p.status === 'pending') return 'pending';
  if (p.status === 'running') return 'running';
  if (p.status === 'skipped') return 'skipped';
  if (p.status === 'failed') return 'failed';
  return p.blocking_open_count > 0 ? `${p.blocking_open_count} blocking` : (p.verdict ?? 'clean');
}

function eventMatchesFilter(e: EventRow, filter: typeof FILTERS[number]): boolean {
  if (filter === 'all') return true;
  if (filter === 'progress') return e.type === 'progress' || e.type === 'halt';
  if (filter === 'error') return e.level === 'error' || /error|fail|halt|blocked/i.test(e.message);
  if (filter === 'tool') return /\[tool_use\]|\[tool_result\]|\[tool\]/i.test(e.message);
  return e.type !== 'stream' || /\[text\]|\[thinking\]/i.test(e.message);
}

/** Ink attach-only TUI client. q / Ctrl-C detach; S opens the explicit Stop menu modal. */
export function App(props: AppProps): React.ReactElement {
  const { store, paths, runId, taskSet, onDetach, onStop, pollMs = 200, initial } = props;
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [run, setRun] = useState<RunRow | undefined>(initial?.run);
  const [progress,setProgress]=useState('');
  const [quit, setQuit] = useState('');
  const [forceError, setForceError] = useState(false);
  const [tasks, setTasks] = useState<TaskRow[]>(initial?.tasks ?? []);
  const [events, setEvents] = useState<EventRow[]>(initial?.events ?? []);
  const [latest, setLatest] = useState<EventRow | undefined>(() => initial?.events?.filter(e => e.type === 'progress').at(-1));
  const [goals, setGoals] = useState<GoalRow[]>(initial?.goals ?? []);
  const [reviewPasses, setReviewPasses] = useState<ReviewPassRow[]>(initial?.reviewPasses ?? []);
  const [openFindings, setOpenFindings] = useState<ReviewFindingRow[]>(initial?.openFindings ?? []);
  const [latestAssessment, setLatestAssessment] = useState<GapAssessmentRow | undefined>(initial?.latestAssessment);
  const [roleCosts, setRoleCosts] = useState<Array<[string, number]>>([]);
  const [selected, setSelected] = useState(0);
  const [focus, setFocus] = useState<'tasks' | 'output'>('tasks');
  const [filterIdx, setFilterIdx] = useState(0);
  const [follow, setFollow] = useState(true);
  const [outputOffset, setOutputOffset] = useState(0);
  const [wrap, setWrap] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [goalsOpen, setGoalsOpen] = useState(false);
  const [stopMenu, setStopMenu] = useState(false);
  const lastEventId = useRef<number>(0);
  const displayedId = useRef(initial?.run?.id);
  const storeRef = useRef(store);
  storeRef.current = store;

  // Bind actions to the rendered run, even if a new lock appears before
  // React paints the next frame. A stale menu cannot control either daemon.
  const controlTarget = (): string | undefined => {
    if (!run || run.id !== displayedId.current) return;
    const lock = readDaemonLock(paths);
    if (lock && (lock.runId !== run.id || lock.pid !== run.pid)) return;
    if (!lock && storeRef.current.latestRun(taskSet)?.id !== run.id) return;
    return live(storeRef.current.getRun(run.id)) ? run.id : undefined;
  };

  const refresh = () => {
    const s = storeRef.current;
    // During launch the lock can precede its SQLite row. Keep the last
    // registered run on screen until the replacement is available.
    const lock = runId ? undefined : readDaemonLock(paths);
    const owner = lock && (taskSet === undefined || lock.taskSet === taskSet) ? s.getRun(lock.runId) : undefined;
    const r = runId ? s.getRun(runId) : owner ?? s.latestRun(taskSet);
    if (!r) return;
    const id = r.id;
    const modeScope = r.mode === 'goals' ? 'goals' : 'roadmap';
    const nextTasks = s.listTasks(r.task_set, { modeScope });
    if (id !== displayedId.current) {
      displayedId.current = id;
      lastEventId.current = 0;
      setEvents([]);
      setLatest(undefined);
      setStopMenu(false);
      setForceError(false);
      setGoalsOpen(false);
      setGoals([]);
      setReviewPasses([]);
      setOpenFindings([]);
      setLatestAssessment(undefined);
      const active = nextTasks.filter(t => !t.parent_id).findIndex(t =>
        t.id === r.current_task_id || ['running', 'advising', 'verifying', 'reviewing'].includes(t.status));
      setSelected(Math.max(0, active));
      setOutputOffset(0);
      setFollow(true);
    }
    setRun(r);
    setQuit(quitLabel(s, r, paths));
    setTasks(nextTasks);
    setProgress(progressSummary(progressView(s,r.task_set,modeScope)));
    if (modeScope === 'goals') {
      setGoals(s.listGoals(r.task_set));
      setReviewPasses(s.listReviewPasses({ taskSet: r.task_set, limit: 20 }));
      setOpenFindings(s.listReviewFindings({ taskSet: r.task_set, status: 'open', limit: 50 }));
      setLatestAssessment(s.latestGapAssessment(r.task_set, r.id));
    }
    const byRole = new Map<string, number>();
    for (const sess of s.listSessions({ taskSet: r.task_set })) {
      const key = sess.role ?? sess.kind;
      byRole.set(key, (byRole.get(key) ?? 0) + Number(sess.cost_usd ?? 0));
    }
    setRoleCosts([...byRole.entries()].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]));
    // Start at the live tail. Replaying thousands of tool calls hides the
    // current phase for minutes when attaching to a long-running task.
    if (!lastEventId.current) setLatest(s.listEvents({ runId: id, type: 'progress', limit: 1 })[0]);
    const newEvents = s.listEvents({ runId: id, afterId: lastEventId.current || undefined, limit: 200 });
    if (newEvents.length) {
      const current = newEvents.filter(e => e.type === 'progress').at(-1);
      if (current) setLatest(current);
      lastEventId.current = newEvents[newEvents.length - 1].id;
      setEvents((prev) => [...prev, ...newEvents].slice(-400));
    }
  };

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, pollMs);
    return () => clearInterval(timer);
  }, [pollMs, paths, runId, taskSet]);

  const isGoalsMode = run?.mode === 'goals' || goals.length > 0;
  const topTasks = tasks.filter((t) => !t.parent_id);
  const safeSelected = Math.min(selected, Math.max(0, topTasks.length - 1));
  const selectedTask = topTasks[safeSelected];
  const filter = FILTERS[filterIdx];
  const filteredEvents = useMemo(() => {
    let list = events.filter((e) => eventMatchesFilter(e, filter));
    if (selectedTask) {
      const taskEvents = list.filter((e) => e.task_id === selectedTask.id || e.task_id?.startsWith(selectedTask.id + '.') ||
        (!e.task_id && (e.type === 'progress' || e.type === 'halt')));
      if (taskEvents.length) list = taskEvents;
    }
    return list;
  }, [events, filter, selectedTask]);
  const rows = Math.max(10, (stdout as unknown as { rows?: number }).rows ?? 24);
  const taskLinesBudget = Math.max(3, Math.min(8, rows - 14));
  const outputLinesBudget = Math.max(3, rows - taskLinesBudget - 11 - (quit ? 1 : 0) - (latest ? 1 : 0));
  const maxOffset = Math.max(0, filteredEvents.length - outputLinesBudget);
  const clampedOffset = Math.max(0, Math.min(outputOffset, maxOffset));
  const visibleEvents = follow
    ? filteredEvents.slice(-outputLinesBudget)
    : filteredEvents.slice(Math.max(0, filteredEvents.length - outputLinesBudget - clampedOffset), Math.max(0, filteredEvents.length - clampedOffset));
  const watchEvent = [...events].reverse().find((e) => e.type === 'watch');

  const detach = () => {
    onDetach?.(run?.id);
    exit();
  };

  const chooseStop = (action: StopAction) => {
    const id = controlTarget();
    if (id && onStop) onStop(action, id);
    else if (id) {
      storeRef.current.enqueueControl({ targetRunId: id, taskSet: run?.task_set ?? 'default', action });
      refresh();
      if (action === 'force_stop' && run?.id === id && run.pid) {
        setForceError(false);
        void forceStopFallback(paths, id, run.pid, 4500).catch(() => {
          if (displayedId.current === id) setForceError(true);
        });
      }
    }
    setStopMenu(false);
  };

  useInput((input, key) => {
    if (input === 'q' || (key.ctrl && input === 'c')) { detach(); return; }
    if (stopMenu) return;
    if (input === 'S' && live(run)) { setStopMenu(true); return; }
    if (input === '?') { setHelpOpen((v) => !v); return; }
    if (input === 'g' && isGoalsMode) { setGoalsOpen((v) => !v); return; }
    if (key.escape) { setHelpOpen(false); setGoalsOpen(false); return; }
    if (key.tab) { setFocus((f) => (f === 'tasks' ? 'output' : 'tasks')); return; }
    if (key.pageUp || (focus === 'output' && key.upArrow)) {
      setFollow(false);
      setOutputOffset((o) => Math.min(maxOffset, Math.min(o, clampedOffset) + outputLinesBudget));
      return;
    }
    if (key.pageDown || (focus === 'output' && key.downArrow)) {
      setOutputOffset((o) => {
        const next = Math.max(0, Math.min(o, clampedOffset) - outputLinesBudget);
        if (next === 0) setFollow(true);
        return next;
      });
      return;
    }
    if (key.upArrow) { setSelected((i) => Math.max(0, i - 1)); return; }
    if (key.downArrow) { setSelected((i) => Math.min(Math.max(0, topTasks.length - 1), i + 1)); return; }
    if (input === 'n') { setSelected((i) => Math.min(Math.max(0, topTasks.length - 1), i + 1)); return; }
    if (input === 'N') { setSelected((i) => Math.max(0, i - 1)); return; }
    if (input === 'p') {
      const id = controlTarget();
      if (!id) return;
      const active = storeRef.current.quitControl(id)?.action;
      if (active === 'force_stop' || active === 'wrap_up') return;
      const action = active === 'pause' || active === 'stop' ? 'resume' : 'pause';
      storeRef.current.enqueueControl({ targetRunId: id, taskSet: run?.task_set ?? 'default', action });
      refresh();
      return;
    }
    if (input === 'a') {
      const id = controlTarget();
      if (id && selectedTask) storeRef.current.enqueueControl({ targetRunId: id, taskSet: run?.task_set ?? 'default', action: 'accept', args: { ids: [selectedTask.id] } });
      return;
    }
    if (input === 'w') {
      const id = controlTarget();
      if (id) storeRef.current.enqueueControl({ targetRunId: id, taskSet: run?.task_set ?? 'default', action: 'watch_now' });
      return;
    }
    if (input === 'c') {
      const id = controlTarget();
      if (id) storeRef.current.enqueueControl({ targetRunId: id, taskSet: run?.task_set ?? 'default', action: 'clear_halt' });
      return;
    }
    if (input === 'f' || input === 'F') { setFilterIdx((i) => (i + (input === 'f' ? 1 : FILTERS.length - 1)) % FILTERS.length); setOutputOffset(0); return; }
    if (input === 't') { setFollow((v) => { if (!v) setOutputOffset(0); return !v; }); return; }
    if (input === 'z') { setWrap((v) => !v); return; }
  });

  const elapsed = run?.started_at ? Math.max(0, Math.round((Date.now() - Date.parse(run.started_at)) / 1000)) : 0;
  const project = paths.root.split(/[\\/]/).filter(Boolean).pop() ?? 'project';
  const subtasks = (parentId: string) => tasks.filter((t) => t.parent_id === parentId);
  const taskStart = Math.max(0, Math.min(safeSelected - Math.floor(taskLinesBudget / 2), Math.max(0, topTasks.length - taskLinesBudget)));
  const visibleTasks = topTasks.slice(taskStart, taskStart + taskLinesBudget);

  const mustGoals = goals.filter((g) => g.priority === 'must');
  const shouldGoals = goals.filter((g) => g.priority === 'should');
  const mustMet = mustGoals.filter((g) => g.status === 'met').length;
  const shouldMet = shouldGoals.filter((g) => g.status === 'met').length;
  const codeRevSummary = summarizeLatestReview(reviewPasses, 'code_review');
  const artPassSummary = summarizeLatestReview(reviewPasses, 'art_pass');

  return (
    <Box flexDirection="column">
      <Box borderStyle="single" paddingX={1} flexDirection="column">
        <Text bold>Symphony v2{isGoalsMode ? ' [GOALS]' : ''} · {project} (run {run?.id ?? 'none'} · pid {run?.pid ?? '-'} · {(run?.status ?? 'offline').toUpperCase()} · {fmtDuration(elapsed)} · {fmtCost(run?.total_cost_usd ?? 0)})</Text>
        {quit ? <Text bold color="yellow">Quit mode: {quit}{forceError && live(run) ? ' · shutdown unconfirmed' : ''}</Text> : null}
        {progress ? <Text dimColor>{progress}</Text> : null}
        {latest ? <Text bold color={latest.level === 'error' ? 'red' : latest.level === 'warning' ? 'yellow' : 'cyan'}>
          {fmtTime(new Date(latest.created_at))} · {latest.message}
        </Text> : null}
        {isGoalsMode ? (
          <Text color="green">
            Goals: must {mustMet}/{mustGoals.length}{shouldGoals.length ? ` · should ${shouldMet}/${shouldGoals.length}` : ''} · CodeRev: {codeRevSummary} · ArtPass: {artPassSummary} · Findings: {openFindings.length} · [g] Details
          </Text>
        ) : null}
        {watchEvent ? <Text color="cyan">[WATCH {fmtTime(new Date(watchEvent.created_at))}] {squash(watchEvent.message, 140)}</Text> : null}
        {roleCosts.length ? <Text dimColor>Role spend: {roleCosts.map(([role, cost]) => `${role} ${fmtCost(cost)}`).join(' · ')}</Text> : null}
      </Box>

      <Box borderStyle="single" paddingX={1} flexDirection="column">
        <Text bold>{isGoalsMode ? 'Synthesized Tasks & Subtasks' : 'Tasks & Ralph Subtasks'} (focus: {focus}){topTasks.length > taskLinesBudget ? ` [${taskStart + 1}-${Math.min(topTasks.length, taskStart + taskLinesBudget)}/${topTasks.length}]` : ''}</Text>
        {!topTasks.length ? <Text dimColor>(no tasks yet)</Text> : visibleTasks.map((t, idx) => {
          const realIdx = taskStart + idx;
          const isSel = realIdx === safeSelected && focus === 'tasks';
          const kids = subtasks(t.id);
          const originBadge = isGoalsMode
            ? ` [${t.origin || 'goal_gap'}${t.goalIds.length ? `·${t.goalIds.join(',')}` : ''}]`
            : '';
          return (
            <Box key={t.id} flexDirection="column">
              <Text {...(isSel ? { color: 'yellow' as const } : {})}>
                {isSel ? '›' : ' '} {statusGlyph(t.status)} {t.id}  {squash(t.title, 38)}{originBadge}  {(t.assigned_role ?? 'workhorse').padEnd(10)} {String(t.attempts).padStart(2)}×  {t.summary ? squash(t.summary, 28) : ''}
              </Text>
              {kids.map((k) => (
                <Text key={k.id} dimColor>    ├─ {statusGlyph(k.status)} {k.id}  {squash(k.title, 40)}  {(k.assigned_role ?? 'workhorse').padEnd(10)}</Text>
              ))}
            </Box>
          );
        })}
      </Box>

      {goalsOpen && isGoalsMode ? (
        <Box borderStyle="single" paddingX={1} flexDirection="column">
          <Text bold color="green">Goals Scorecard, Reviews & Open Findings ([g]/Esc to close)</Text>
          {goals.length ? goals.map((g) => (
            <Text key={g.id}>  {goalGlyph(g.status)} {g.id} [{g.priority}] {g.status.padEnd(8)} {squash(g.title, 70)}</Text>
          )) : <Text dimColor>  (no goals recorded yet)</Text>}
          {latestAssessment ? (
            <Text dimColor>  Gap #{latestAssessment.assessment_num}: {latestAssessment.decision} — {squash(latestAssessment.rationale, 100)}</Text>
          ) : null}
          {openFindings.length ? (
            <Box flexDirection="column">
              <Text bold>Open Findings ({openFindings.length}):</Text>
              {openFindings.slice(0, 6).map((f) => (
                <Text key={f.id} color={f.severity === 'critical' || f.severity === 'high' ? 'red' : 'yellow'}>
                  {'  '}[{f.classification==='subjective_judgment'?'owner review':f.severity}] {f.pass_kind} {f.finding_key}: {squash(f.title, 70)}
                </Text>
              ))}
            </Box>
          ) : <Text dimColor>  Open findings: none</Text>}
        </Box>
      ) : null}

      <Box borderStyle="single" paddingX={1} flexDirection="column">
        <Text bold>Live Output · {selectedTask?.id ?? 'run'} (filter: {filter} · follow: {follow ? 'ON' : 'OFF'} · wrap: {wrap ? 'ON' : 'OFF'}){!follow && filteredEvents.length > outputLinesBudget ? ` [scroll -${clampedOffset}/${maxOffset}]` : ''}</Text>
        {visibleEvents.length === 0 ? <Text dimColor>(no output yet)</Text> : visibleEvents.map((e) => (
          <Text key={e.id} {...(wrap ? {} : { wrap: 'truncate-end' })}>
            {fmtTime(new Date(e.created_at))} [{e.type}] {squash(e.message, wrap ? 400 : 130)}
          </Text>
        ))}
      </Box>

      {stopMenu ? (
        <StopModal runId={run?.id} onChoose={chooseStop} onCancel={() => setStopMenu(false)} />
      ) : null}

      {helpOpen ? (
        <Box borderStyle="single" paddingX={1} flexDirection="column">
          <Text bold>Keys</Text>
          <Text>[q] Detach · [S] Stop Menu · [p] Request/cancel boundary pause · [a] Accept · [w] Watch · {isGoalsMode ? '[g] Goals · ' : ''}[f/F] Filter · [t] Follow · [z] Wrap · [Tab] Focus · [n/N] Next/Prev · [?] Help</Text>
          <Text dimColor>Detaching never stops the daemon or active LLM session.</Text>
        </Box>
      ) : null}

      <Text dimColor>[q] Detach  {live(run) ? '[S] Stop Menu  [p] Pause/cancel  ' : run?.status === 'paused' ? 'Resume with symphony run  ' : ''}[a] Accept  [w] Watch  {isGoalsMode ? '[g] Goals  ' : ''}[f] Filter  [t] Follow  [Tab] Focus  [PgUp/PgDn] Scroll  [?] Help</Text>
    </Box>
  );
}

export interface StopModalProps {
  runId?: string;
  onChoose: (action: StopAction) => void;
  onCancel: () => void;
}

/** Standalone stop confirmation modal exported for component tests. */
export function StopModal(props: StopModalProps): React.ReactElement {
  const [choice, setChoice] = useState(0);
  const options = stopOptions;
  useInput((input, key) => {
    if (key.escape) { props.onCancel(); return; }
    if (key.upArrow) { setChoice((i) => Math.max(0, i - 1)); return; }
    if (key.downArrow) { setChoice((i) => Math.min(options.length - 1, i + 1)); return; }
    if (input === '1') { props.onChoose('pause'); return; }
    if (input === '2') { props.onChoose('wrap_up'); return; }
    if (input === '3') { props.onChoose('force_stop'); return; }
    if (key.return) props.onChoose(options[choice].action);
  });
  return (
    <Box borderStyle="double" paddingX={1} flexDirection="column">
      <Text bold color="red">Stop daemon (run {props.runId ?? 'none'})?</Text>
      {options.map((o, i) => <Text key={o.action}>{choice === i ? '›' : ' '} {i + 1}) {o.label}</Text>)}
      <Text dimColor>↑/↓ select · Enter confirm · Esc cancel</Text>
    </Box>
  );
}
