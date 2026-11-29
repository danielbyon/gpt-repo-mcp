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

    [DllImport("kernel32.dll", EntryPoint = "LocalFree")]
    private static extern IntPtr LocalFree(IntPtr memory);

    public static Dictionary<string, object> Read(string path, bool useFreshHandle)
    {
        IntPtr owner = IntPtr.Zero;
        IntPtr group = IntPtr.Zero;
        IntPtr dacl = IntPtr.Zero;
        IntPtr sacl = IntPtr.Zero;
        IntPtr descriptorPointer = IntPtr.Zero;
        IntPtr file = IntPtr.Zero;
        file = CreateFile(path, 0x00020000 | 0x00000080, 0x00000001 | 0x00000002 | 0x00000004,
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

        uint status = useFreshHandle
            ? GetSecurityInfo(file, 1, 7, out owner, out group, out dacl, out sacl, out descriptorPointer)
            : GetNamedSecurityInfo(path, 1, 7, out owner, out group, out dacl, out sacl, out descriptorPointer);
        if (status != 0)
        {
            if (file != IntPtr.Zero) CloseHandle(file);
            throw new InvalidOperationException((useFreshHandle ? "GetSecurityInfo" : "GetNamedSecurityInfoW") +
                " failed with status " + status + ".");
        }

        try
        {
            int length = checked((int)GetSecurityDescriptorLength(descriptorPointer));
            byte[] descriptorBytes = new byte[length];
            Marshal.Copy(descriptorPointer, descriptorBytes, 0, length);
            var descriptor = new RawSecurityDescriptor(descriptorBytes, 0);
            if (descriptor.DiscretionaryAcl == null)
                throw new InvalidOperationException("The file descriptor has no DACL.");

            var aces = new List<Dictionary<string, object>>();
            for (int index = 0; index < descriptor.DiscretionaryAcl.Count; index++)
            {
                GenericAce ace = descriptor.DiscretionaryAcl[index];
                var qualified = ace as QualifiedAce;
                byte[] aceBytes = new byte[ace.BinaryLength];
                ace.GetBinaryForm(aceBytes, 0);
                aces.Add(new Dictionary<string, object>
                {
                    { "order", index },
                    { "type", ace.AceType.ToString() },
                    { "flags", (int)ace.AceFlags },
                    { "accessMask", qualified == null ? null : (object)qualified.AccessMask },
                    { "sid", qualified == null || qualified.SecurityIdentifier == null ? null : qualified.SecurityIdentifier.Value },
                    { "bytesHex", BitConverter.ToString(aceBytes).Replace("-", "") }
                });
            }

            return new Dictionary<string, object>
            {
                { "owner", descriptor.Owner == null ? null : descriptor.Owner.Value },
                { "group", descriptor.Group == null ? null : descriptor.Group.Value },
                { "fileIdentity", fileIdentity },
                { "controlFlags", (int)descriptor.ControlFlags },
                { "daclProtected", (descriptor.ControlFlags & ControlFlags.DiscretionaryAclProtected) != 0 },
                { "aces", aces.ToArray() }
            };
        }
        finally
        {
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
