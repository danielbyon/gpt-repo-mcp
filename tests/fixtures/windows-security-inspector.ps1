param(
    [Parameter(Mandatory = $true)][string]$Path,
    [ValidateSet("named", "handle")][string]$Api = "named"
)

$ErrorActionPreference = "Stop"

# Read the descriptor through Win32 and decode the returned bytes for the test.
$source = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.AccessControl;

public static class WindowsSecurityInspector
{
    [DllImport("advapi32.dll", EntryPoint = "GetNamedSecurityInfoW", CharSet = CharSet.Unicode)]
    private static extern uint GetNamedSecurityInfo(
        string path,
        uint objectType,
        uint securityInformation,
        out IntPtr owner,
        out IntPtr group,
        out IntPtr dacl,
        out IntPtr sacl,
        out IntPtr descriptor);

    [DllImport("advapi32.dll", EntryPoint = "GetSecurityInfo")]
    private static extern uint GetSecurityInfo(
        IntPtr handle,
        uint objectType,
        uint securityInformation,
        out IntPtr owner,
        out IntPtr group,
        out IntPtr dacl,
        out IntPtr sacl,
        out IntPtr descriptor);

    [DllImport("kernel32.dll", EntryPoint = "CreateFileW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateFile(
        string path,
        uint desiredAccess,
        uint shareMode,
        IntPtr securityAttributes,
        uint creationDisposition,
        uint flagsAndAttributes,
        IntPtr templateFile);

    [DllImport("kernel32.dll", EntryPoint = "CloseHandle")]
    private static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", EntryPoint = "SetLastError")]
    private static extern void SetLastError(uint error);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool OpenProcessToken(IntPtr process, uint desiredAccess, out IntPtr token);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool LookupPrivilegeValue(string systemName, string name, out Luid luid);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AdjustTokenPrivileges(
        IntPtr token,
        bool disableAllPrivileges,
        ref TokenPrivileges newState,
        uint bufferLength,
        IntPtr previousState,
        IntPtr returnLength);

    [StructLayout(LayoutKind.Sequential)]
    private struct Luid
    {
        public uint lowPart;
        public int highPart;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct LuidAndAttributes
    {
        public Luid luid;
        public uint attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct TokenPrivileges
    {
        public uint privilegeCount;
        public LuidAndAttributes privileges;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FileTime
    {
        public uint lowDateTime;
        public uint highDateTime;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ByHandleFileInformation
    {
        public uint fileAttributes;
        public FileTime creationTime;
        public FileTime lastAccessTime;
        public FileTime lastWriteTime;
        public uint volumeSerialNumber;
        public uint fileSizeHigh;
        public uint fileSizeLow;
        public uint numberOfLinks;
        public uint fileIndexHigh;
        public uint fileIndexLow;
    }

    [DllImport("kernel32.dll", EntryPoint = "GetFileInformationByHandle", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetFileInformationByHandle(
        IntPtr handle,
        out ByHandleFileInformation information);

    [DllImport("advapi32.dll", EntryPoint = "GetSecurityDescriptorLength")]
    private static extern uint GetSecurityDescriptorLength(IntPtr descriptor);

    [DllImport("advapi32.dll", EntryPoint = "GetSecurityDescriptorControl")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetSecurityDescriptorControl(
        IntPtr descriptor,
        out ushort control,
        out uint revision);

    [DllImport("kernel32.dll", EntryPoint = "LocalFree")]
    private static extern IntPtr LocalFree(IntPtr memory);

    private static void EnableSeSecurityPrivilege()
    {
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), 0x20 | 0x8, out token))
            throw new InvalidOperationException("OpenProcessToken failed with error " + Marshal.GetLastWin32Error() + ".");
        try
        {
            Luid luid;
            if (!LookupPrivilegeValue(null, "SeSecurityPrivilege", out luid))
                throw new InvalidOperationException("LookupPrivilegeValue failed with error " + Marshal.GetLastWin32Error() + ".");
            TokenPrivileges privileges = new TokenPrivileges
            {
                privilegeCount = 1,
                privileges = new LuidAndAttributes { luid = luid, attributes = 0x2 }
            };
            SetLastError(0);
            if (!AdjustTokenPrivileges(token, false, ref privileges, 0, IntPtr.Zero, IntPtr.Zero))
                throw new InvalidOperationException("AdjustTokenPrivileges failed with error " + Marshal.GetLastWin32Error() + ".");
            int error = Marshal.GetLastWin32Error();
            if (error == 1300)
                throw new UnauthorizedAccessException("SeSecurityPrivilege is not assigned to the test process.");
        }
        finally
        {
            CloseHandle(token);
        }
    }

    private static List<Dictionary<string, object>> ReadAces(RawAcl acl, bool accessOnly)
    {
        var aces = new List<Dictionary<string, object>>();
        if (acl == null) return aces;
        for (int index = 0; index < acl.Count; index++)
        {
            GenericAce ace = acl[index];
            int aceType = (int)ace.AceType;
            if (accessOnly && (aceType == 2 || aceType == 7 || aceType == 13 || aceType == 15))
                continue;
            byte[] aceBytes = new byte[ace.BinaryLength];
            ace.GetBinaryForm(aceBytes, 0);
            var known = ace as KnownAce;
            aces.Add(new Dictionary<string, object>
            {
                { "order", index },
                { "type", ace.AceType.ToString() },
                { "flags", (int)ace.AceFlags },
                { "accessMask", known == null ? null : (object)known.AccessMask },
                { "sid", known == null || known.SecurityIdentifier == null ? null : known.SecurityIdentifier.Value },
                { "bytesHex", BitConverter.ToString(aceBytes).Replace("-", "") }
            });
        }
        return aces;
    }

    public static Dictionary<string, object> Read(string path, bool useFreshHandle)
    {
        IntPtr owner = IntPtr.Zero;
        IntPtr group = IntPtr.Zero;
        IntPtr dacl = IntPtr.Zero;
        IntPtr sacl = IntPtr.Zero;
        IntPtr descriptorPointer = IntPtr.Zero;
        IntPtr saclDescriptorPointer = IntPtr.Zero;
        IntPtr file = IntPtr.Zero;
        EnableSeSecurityPrivilege();
        file = CreateFile(path, 0x00020000 | 0x00000080 | 0x01000000, 0x00000001 | 0x00000002 | 0x00000004,
            IntPtr.Zero, 3, 0x00000080 | 0x02000000, IntPtr.Zero);
        if (file == new IntPtr(-1))
            throw new InvalidOperationException("CreateFileW failed with error " + Marshal.GetLastWin32Error() + ".");

        ByHandleFileInformation fileInformation;
        if (!GetFileInformationByHandle(file, out fileInformation))
        {
            int error = Marshal.GetLastWin32Error();
            CloseHandle(file);
            throw new InvalidOperationException("GetFileInformationByHandle failed with error " + error + ".");
        }
        string fileIdentity = fileInformation.volumeSerialNumber.ToString("X8") + ":" +
            fileInformation.fileIndexHigh.ToString("X8") + fileInformation.fileIndexLow.ToString("X8");

        // Keep the owner/group/DACL and access-SACL queries in separate descriptor allocations.
        uint status = useFreshHandle
            ? GetSecurityInfo(file, 1, 7, out owner, out group, out dacl, out sacl, out descriptorPointer)
            : GetNamedSecurityInfo(path, 1, 7, out owner, out group, out dacl, out sacl, out descriptorPointer);
        if (status == 0)
        {
            IntPtr ignoredOwner;
            IntPtr ignoredGroup;
            IntPtr ignoredDacl;
            status = useFreshHandle
                ? GetSecurityInfo(file, 1, 0x1F0, out ignoredOwner, out ignoredGroup, out ignoredDacl,
                    out sacl, out saclDescriptorPointer)
                : GetNamedSecurityInfo(path, 1, 0x1F0, out ignoredOwner, out ignoredGroup, out ignoredDacl,
                    out sacl, out saclDescriptorPointer);
        }
        if (status != 0)
        {
            if (file != IntPtr.Zero) CloseHandle(file);
            if (saclDescriptorPointer != IntPtr.Zero) LocalFree(saclDescriptorPointer);
            if (descriptorPointer != IntPtr.Zero) LocalFree(descriptorPointer);
            throw new InvalidOperationException((useFreshHandle ? "GetSecurityInfo" : "GetNamedSecurityInfoW") +
                " failed with status " + status + ".");
        }

        try
        {
            if (descriptorPointer == IntPtr.Zero || saclDescriptorPointer == IntPtr.Zero)
                throw new InvalidOperationException("A security query returned no descriptor.");
            int length = checked((int)GetSecurityDescriptorLength(descriptorPointer));
            int saclLength = checked((int)GetSecurityDescriptorLength(saclDescriptorPointer));
            if (length == 0 || saclLength == 0)
                throw new InvalidOperationException("A security query returned an empty descriptor.");
            byte[] descriptorBytes = new byte[length];
            Marshal.Copy(descriptorPointer, descriptorBytes, 0, length);
            var descriptor = new RawSecurityDescriptor(descriptorBytes, 0);
            if (descriptor.DiscretionaryAcl == null)
                throw new InvalidOperationException("The file descriptor has no DACL.");
            byte[] saclDescriptorBytes = new byte[saclLength];
            Marshal.Copy(saclDescriptorPointer, saclDescriptorBytes, 0, saclLength);
            var saclDescriptor = new RawSecurityDescriptor(saclDescriptorBytes, 0);
            ushort saclControl;
            uint saclRevision;
            if (!GetSecurityDescriptorControl(saclDescriptorPointer, out saclControl, out saclRevision))
                throw new InvalidOperationException("GetSecurityDescriptorControl failed with error " + Marshal.GetLastWin32Error() + ".");

            return new Dictionary<string, object>
            {
                { "owner", descriptor.Owner == null ? null : descriptor.Owner.Value },
                { "group", descriptor.Group == null ? null : descriptor.Group.Value },
                { "fileIdentity", fileIdentity },
                { "controlFlags", (int)descriptor.ControlFlags },
                { "daclProtected", (descriptor.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0 },
                { "aces", ReadAces(descriptor.DiscretionaryAcl, false).ToArray() },
                { "saclControlFlags", (int)saclControl & 0x2a00 },
                { "saclAces", ReadAces(saclDescriptor.SystemAcl, true).ToArray() }
            };
        }
        finally
        {
            if (saclDescriptorPointer != IntPtr.Zero)
                LocalFree(saclDescriptorPointer);
            if (descriptorPointer != IntPtr.Zero)
                LocalFree(descriptorPointer);
            if (file != IntPtr.Zero)
                CloseHandle(file);
        }
    }
}
'@

Add-Type -TypeDefinition $source -Language CSharp
$observation = [WindowsSecurityInspector]::Read($Path, $Api -eq "handle")
ConvertTo-Json -InputObject $observation -Depth 8 -Compress
