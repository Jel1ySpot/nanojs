//! A Winsock duplication record is valid once, in the target process only.
//! It travels on the authenticated local IPC pipe after the frame payload.
use std::io;
use std::os::windows::io::{AsRawSocket, FromRawSocket, OwnedSocket};
use windows_sys::Win32::Networking::WinSock::*;

pub(in crate::native) const SIZE: usize = std::mem::size_of::<WSAPROTOCOL_INFOW>();

fn last_error() -> io::Error {
    // SAFETY: reads the calling thread's Winsock error.
    io::Error::from_raw_os_error(unsafe { WSAGetLastError() })
}

pub(in crate::native) fn export(socket: &OwnedSocket, peer: u32) -> io::Result<[u8; SIZE]> {
    if peer == 0 {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    // Use initialized, aligned storage even for provider-reserved fields.
    #[repr(C)]
    union Record {
        info: WSAPROTOCOL_INFOW,
        bytes: [u8; SIZE],
    }
    let mut record = Record { bytes: [0; SIZE] };
    // SAFETY: socket stays owned for the call, record is aligned and large
    // enough for the native structure. Its full byte range was initialized.
    unsafe {
        if WSADuplicateSocketW(socket.as_raw_socket() as SOCKET, peer, &mut record.info) != 0 {
            return Err(last_error());
        }
        Ok(record.bytes)
    }
}

pub(in crate::native) fn import(bytes: [u8; SIZE]) -> io::Result<OwnedSocket> {
    // SAFETY: the Win32 record contains only integers and fixed integer arrays.
    // Byte alignment is not assumed for data received on the pipe.
    let info = unsafe { std::ptr::read_unaligned(bytes.as_ptr().cast::<WSAPROTOCOL_INFOW>()) };
    if ![AF_INET as i32, AF_INET6 as i32].contains(&info.iAddressFamily)
        || !matches!(
            (info.iSocketType, info.iProtocol),
            (SOCK_STREAM, IPPROTO_TCP) | (SOCK_DGRAM, IPPROTO_UDP)
        )
        || !(0..=7).contains(&info.ProtocolChain.ChainLen)
    {
        return Err(io::ErrorKind::InvalidData.into());
    }
    // The receiver may have used only named pipes so far. Hold one Winsock
    // startup reference for the process lifetime, including all worker realms.
    static START: std::sync::OnceLock<i32> = std::sync::OnceLock::new();
    // SAFETY: WSAStartup initializes one WSADATA. No pointers escape.
    let status = *START.get_or_init(|| unsafe { WSAStartup(0x202, &mut WSADATA::default()) });
    if status != 0 {
        return Err(io::Error::from_raw_os_error(status));
    }
    // SAFETY: the record stays alive until Winsock consumes it. A successful
    // WSASocketW returns a new non-inheritable socket owned by this process.
    unsafe {
        let raw = WSASocketW(
            FROM_PROTOCOL_INFO,
            FROM_PROTOCOL_INFO,
            FROM_PROTOCOL_INFO,
            &info,
            0,
            WSA_FLAG_OVERLAPPED | WSA_FLAG_NO_HANDLE_INHERIT,
        );
        if raw == INVALID_SOCKET {
            return Err(last_error());
        }
        Ok(OwnedSocket::from_raw_socket(raw as _))
    }
}
