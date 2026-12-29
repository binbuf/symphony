// Windows 10+ one-shot Node boundary. The helper runs in the controller,
// an ephemeral capability-free AppContainer runs the staged script.
// The child is assigned to a kill-on-close job atomically at creation.
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

internal static class ContainedNode {
    [StructLayout(LayoutKind.Sequential)]
    struct Capabilities { public IntPtr sid, list; public uint count, reserved; }
    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedStartup {
        public int cb;
        public IntPtr reserved, desktop, title;
        public int x,y,sx,sy,cx,cy,fill,flags;
        public short show,reserved2;
        public IntPtr other,input,output,error,attributes;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo { public IntPtr process, thread; public uint pid, tid; }
    [StructLayout(LayoutKind.Sequential)]
    struct JobLimits {
        public long processTime, jobTime;
        public uint flags;
        public UIntPtr minWorking,maxWorking;
        public uint active;
        public UIntPtr affinity;
        public uint priority,schedule;
        public ulong readOps,writeOps,otherOps,readBytes,writeBytes,otherBytes;
        public UIntPtr processMemory,jobMemory,peakProcess,peakJob;
    }
    [DllImport("userenv.dll",CharSet=CharSet.Unicode)]
    static extern int CreateAppContainerProfile(string name,string display,string description,IntPtr caps,uint count,out IntPtr sid);
    [DllImport("userenv.dll",CharSet=CharSet.Unicode)]
    static extern int DeleteAppContainerProfile(string name);
    [DllImport("kernel32.dll",SetLastError=true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr list,int count,int flags,ref IntPtr size);
    [DllImport("kernel32.dll",SetLastError=true)]
    static extern bool UpdateProcThreadAttribute(IntPtr list,int flags,IntPtr attr,IntPtr value,IntPtr size,IntPtr previous,IntPtr result);
    [DllImport("kernel32.dll",SetLastError=true,CharSet=CharSet.Unicode)]
    static extern bool CreateProcessW(string app,StringBuilder command,IntPtr process,IntPtr thread,bool inherit,uint flags,
        IntPtr env,string dir,ref ExtendedStartup startup,out ProcessInfo info);
    [DllImport("kernel32.dll",SetLastError=true)]
    static extern IntPtr CreateJobObjectW(IntPtr attrs,IntPtr name);
    [DllImport("kernel32.dll",SetLastError=true)]
    static extern bool SetInformationJobObject(IntPtr job,int kind,ref JobLimits limits,int size);
    [DllImport("kernel32.dll",SetLastError=true)]
    static extern IntPtr GetStdHandle(int kind);
    [DllImport("kernel32.dll",SetLastError=true)]
    static extern bool SetHandleInformation(IntPtr handle,uint mask,uint flags);
    [DllImport("kernel32.dll",SetLastError=true)]
    static extern uint WaitForSingleObject(IntPtr handle,uint timeout);
    [DllImport("kernel32.dll",SetLastError=true)]
    static extern bool GetExitCodeProcess(IntPtr process,out uint code);
    [DllImport("kernel32.dll",SetLastError=true)]
    static extern bool TerminateJobObject(IntPtr job,uint code);
    [DllImport("kernel32.dll",SetLastError=true)]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32.dll",SetLastError=true)]
    static extern bool OpenProcessToken(IntPtr process,uint access,out IntPtr token);
    [DllImport("advapi32.dll",SetLastError=true)]
    static extern bool GetTokenInformation(IntPtr token,int kind,IntPtr data,int size,out int written);
    [DllImport("kernel32.dll",SetLastError=true)]
    static extern uint ResumeThread(IntPtr thread);

    static void Check(bool ok) { if(!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
    static void Grant(string path,SecurityIdentifier id,FileSystemRights rights) {
        var dir=new DirectoryInfo(path);
        if(!dir.Exists || (dir.Attributes & FileAttributes.ReparsePoint)!=0) throw new IOException("Unsafe staging directory");
        var acl=dir.GetAccessControl();
        acl.AddAccessRule(new FileSystemAccessRule(id,rights,InheritanceFlags.ContainerInherit|InheritanceFlags.ObjectInherit,
            PropagationFlags.None,AccessControlType.Allow));
        dir.SetAccessControl(acl);
    }
    static void Attribute(IntPtr list,int key,IntPtr value,int length) {
        Check(UpdateProcThreadAttribute(list,0,new IntPtr(key),value,new IntPtr(length),IntPtr.Zero,IntPtr.Zero));
    }
    static void RemoveProfile(string profile) {
        int hr=0;
        for(int i=0;i<5;i++) {
            hr=DeleteAppContainerProfile(profile);
            if(hr>=0 || hr==unchecked((int)0x80070002) || hr==unchecked((int)0x80070003)) return;
            System.Threading.Thread.Sleep(100);
        }
        Marshal.ThrowExceptionForHR(hr);
    }
    static int Main(string[] args) {
        try { return Launch(args); }
        catch(Exception e) { Console.Error.WriteLine("Windows isolation cleanup failed: "+e); return 125; }
    }
    static int Launch(string[] args) {
        string profile="Symphony."+Guid.ParseExact(Environment.GetEnvironmentVariable("SYMPHONY_PROFILE"),"N").ToString("N");
        if(args.Length==1 && args[0]=="cleanup") { RemoveProfile(profile); return 0; }
        bool created=false;
        try {
            if(args.Length!=1 || IntPtr.Size!=8) throw new InvalidOperationException("Expected 64-bit Windows");
            uint timeout=uint.Parse(args[0]);
            string root=Directory.GetCurrentDirectory();
            string work=Path.Combine(root,"work");
            string runtime=Path.Combine(root,"runtime");
            string exe=Path.Combine(runtime,"node.exe");
            var caps=new Capabilities();
            Marshal.ThrowExceptionForHR(CreateAppContainerProfile(profile,profile,"Symphony isolated process",IntPtr.Zero,0,out caps.sid));
            created=true;
            var sid=new SecurityIdentifier(caps.sid);
            Grant(runtime,sid,FileSystemRights.ReadAndExecute);
            Grant(work,sid,FileSystemRights.Modify);

            IntPtr job=CreateJobObjectW(IntPtr.Zero,IntPtr.Zero);
            Check(job!=IntPtr.Zero);
            var limits=new JobLimits();
            // KILL_ON_JOB_CLOSE | ACTIVE_PROCESS | PROCESS_MEMORY | DIE_ON_UNHANDLED_EXCEPTION
            limits.flags=0x2000|0x8|0x100|0x400;
            limits.active=1;
            limits.processMemory=new UIntPtr(536870912);
            Check(SetInformationJobObject(job,9,ref limits,Marshal.SizeOf(limits)));

            var start=new ExtendedStartup();
            start.cb=Marshal.SizeOf(start);
            start.flags=0x100;
            start.input=GetStdHandle(-10);
            start.output=GetStdHandle(-11);
            start.error=GetStdHandle(-12);
            IntPtr size=IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero,3,0,ref size);
            start.attributes=Marshal.AllocHGlobal(size);
            Check(InitializeProcThreadAttributeList(start.attributes,3,0,ref size));
            IntPtr capData=Marshal.AllocHGlobal(Marshal.SizeOf(caps));
            Marshal.StructureToPtr(caps,capData,false);
            Attribute(start.attributes,0x20009,capData,Marshal.SizeOf(caps));
            IntPtr jobData=Marshal.AllocHGlobal(IntPtr.Size);
            Marshal.WriteIntPtr(jobData,job);
            Attribute(start.attributes,0x2000D,jobData,IntPtr.Size);
            IntPtr handles=Marshal.AllocHGlobal(3*IntPtr.Size);
            int offset=0;
            foreach(IntPtr h in new[]{start.input,start.output,start.error}) {
                Check(SetHandleInformation(h,1,1));
                Marshal.WriteIntPtr(handles,offset,h);
                offset+=IntPtr.Size;
            }
            Attribute(start.attributes,0x20002,handles,offset);
            var command=new StringBuilder("\""+exe+"\" --permission --no-addons --preserve-symlinks --preserve-symlinks-main "+
                "\"--allow-fs-read="+work+"\" \"--allow-fs-read="+runtime+"\" \"--allow-fs-write="+work+"\" \""+Path.Combine(runtime,"entry.cjs")+"\"");
            ProcessInfo info;
            // EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_NO_WINDOW
            // CREATE_UNICODE_ENVIRONMENT. Never forward helper profile paths to the child.
            string system=Environment.GetEnvironmentVariable("SystemRoot");
            string[] vars={"APPDATA="+work,"HOME="+work,"LOCALAPPDATA="+work,"SystemRoot="+system,
                "TEMP="+work,"TMP="+work,"USERPROFILE="+work,"WINDIR="+system};
            IntPtr block=Marshal.StringToHGlobalUni(String.Join("\0",vars)+"\0\0");
            try {
                Check(CreateProcessW(exe,command,IntPtr.Zero,IntPtr.Zero,true,0x08080404,block,work,ref start,out info));
            } finally { Marshal.FreeHGlobal(block); }
            try {
                IntPtr token;
                Check(OpenProcessToken(info.process,8,out token));
                IntPtr data=Marshal.AllocHGlobal(4);
                int written;
                Check(GetTokenInformation(token,29,data,4,out written));
                if(Marshal.ReadInt32(data)!=1) throw new InvalidOperationException("AppContainer token required");
                CloseHandle(token);
                Check(ResumeThread(info.thread)==1);
                if(WaitForSingleObject(info.process,timeout)!=0) {
                    Check(TerminateJobObject(job,124));
                    Check(WaitForSingleObject(info.process,5000)==0);
                    return 124;
                }
                uint code;
                Check(GetExitCodeProcess(info.process,out code));
                return (int)code;
            } finally {
                CloseHandle(job);
                CloseHandle(info.thread);
                CloseHandle(info.process);
            }
        } catch(Exception e) {
            Console.Error.WriteLine("Windows isolation unavailable: "+e);
            return 125;
        } finally {
            if(created) RemoveProfile(profile);
        }
    }
}
