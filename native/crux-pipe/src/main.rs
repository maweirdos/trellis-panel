#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

#[cfg(not(windows))]
compile_error!("crux-pipe is Windows-only");

use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::ffi::{c_void, OsStr};
use std::io::{self, BufRead, BufReader, Write};
use std::mem::{size_of, zeroed};
use std::os::windows::ffi::OsStrExt;
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant};

type Handle = *mut c_void;
type Bool = i32;

const INVALID_HANDLE_VALUE: Handle = -1isize as Handle;

const PIPE_ACCESS_DUPLEX: u32 = 0x0000_0003;
const FILE_FLAG_FIRST_PIPE_INSTANCE: u32 = 0x0008_0000;
const FILE_FLAG_OVERLAPPED: u32 = 0x4000_0000;
const PIPE_REJECT_REMOTE_CLIENTS: u32 = 0x0000_0008;
const PIPE_MAX_INSTANCES: u32 = 16;
const PIPE_BUFFER_SIZE: u32 = 4096;

const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x0000_1000;
const SYNCHRONIZE: u32 = 0x0010_0000;
const TOKEN_QUERY: u32 = 0x0000_0008;
const TOKEN_USER_CLASS: u32 = 1;

const SECURITY_DESCRIPTOR_REVISION: u32 = 1;
const SE_DACL_PROTECTED: u16 = 0x1000;
const ACL_REVISION: u32 = 2;
const FILE_ALL_ACCESS: u32 = 0x001F_01FF;

const WAIT_OBJECT_0: u32 = 0x0000_0000;
const WAIT_TIMEOUT: u32 = 0x0000_0102;
const INFINITE: u32 = 0xFFFF_FFFF;

const ERROR_PIPE_CONNECTED: u32 = 535;
const ERROR_IO_PENDING: u32 = 997;

/// Offset from Windows FILETIME epoch (1601-01-01) to .NET DateTime UTC ticks (0001-01-01).
const FILETIME_TO_DOTNET_TICKS: u64 = 504_911_232_000_000_000;

const MAX_CONNECTIONS: usize = 16;
const MAX_FRAME_BYTES: usize = 262_144;
const MAX_STDIN_LINE_BYTES: usize = 400_000;
const MAX_PEER_QUEUED_FRAMES: usize = 32;
const MAX_PEER_QUEUED_BYTES: usize = 1_048_576;
const MAX_TOTAL_QUEUED_BYTES: usize = 4_194_304;
const WRITE_TIMEOUT: Duration = Duration::from_secs(5);
const EXIT_FAILURE_CODE: i32 = 71;

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct FileTime {
    dw_low_date_time: u32,
    dw_high_date_time: u32,
}

#[repr(C)]
struct SecurityAttributes {
    n_length: u32,
    lp_security_descriptor: *mut c_void,
    b_inherit_handle: Bool,
}

#[repr(C)]
struct Overlapped {
    internal: usize,
    internal_high: usize,
    offset: u32,
    offset_high: u32,
    h_event: Handle,
}

#[repr(C)]
struct SidAndAttributes {
    sid: *mut c_void,
    attributes: u32,
}

#[repr(C)]
struct TokenUser {
    user: SidAndAttributes,
}

#[link(name = "kernel32")]
extern "system" {
    fn GetLastError() -> u32;
    fn GetCurrentProcess() -> Handle;
    fn CloseHandle(handle: Handle) -> Bool;
    fn LocalFree(hmem: *mut c_void) -> *mut c_void;
    fn CreateEventW(
        lp_event_attributes: *const c_void,
        b_manual_reset: Bool,
        b_initial_state: Bool,
        lp_name: *const u16,
    ) -> Handle;
    fn SetEvent(h_event: Handle) -> Bool;
    fn ResetEvent(h_event: Handle) -> Bool;
    fn CreateNamedPipeW(
        lp_name: *const u16,
        dw_open_mode: u32,
        dw_pipe_mode: u32,
        n_max_instances: u32,
        n_out_buffer_size: u32,
        n_in_buffer_size: u32,
        n_default_time_out: u32,
        lp_security_attributes: *mut SecurityAttributes,
    ) -> Handle;
    fn ConnectNamedPipe(h_named_pipe: Handle, lp_overlapped: *mut Overlapped) -> Bool;
    fn DisconnectNamedPipe(h_named_pipe: Handle) -> Bool;
    fn GetNamedPipeClientProcessId(pipe: Handle, client_process_id: *mut u32) -> Bool;
    fn ReadFile(
        h_file: Handle,
        lp_buffer: *mut c_void,
        n_number_of_bytes_to_read: u32,
        lp_number_of_bytes_read: *mut u32,
        lp_overlapped: *mut Overlapped,
    ) -> Bool;
    fn WriteFile(
        h_file: Handle,
        lp_buffer: *const c_void,
        n_number_of_bytes_to_write: u32,
        lp_number_of_bytes_written: *mut u32,
        lp_overlapped: *mut Overlapped,
    ) -> Bool;
    fn GetOverlappedResult(
        h_file: Handle,
        lp_overlapped: *mut Overlapped,
        lp_number_of_bytes_transferred: *mut u32,
        b_wait: Bool,
    ) -> Bool;
    fn CancelIoEx(h_file: Handle, lp_overlapped: *const Overlapped) -> Bool;
    fn OpenProcess(dw_desired_access: u32, b_inherit_handle: Bool, dw_process_id: u32) -> Handle;
    fn GetProcessTimes(
        h_process: Handle,
        lp_creation_time: *mut FileTime,
        lp_exit_time: *mut FileTime,
        lp_kernel_time: *mut FileTime,
        lp_user_time: *mut FileTime,
    ) -> Bool;
    fn GetSystemTimeAsFileTime(lp_system_time_as_file_time: *mut FileTime);
    fn QueryFullProcessImageNameW(
        h_process: Handle,
        dw_flags: u32,
        lp_exe_name: *mut u16,
        lpdw_size: *mut u32,
    ) -> Bool;
    fn WaitForSingleObject(h_handle: Handle, dw_milliseconds: u32) -> u32;
    fn WaitForMultipleObjects(
        n_count: u32,
        lp_handles: *const Handle,
        b_wait_all: Bool,
        dw_milliseconds: u32,
    ) -> u32;
    fn TerminateProcess(h_process: Handle, u_exit_code: u32) -> Bool;
}

#[link(name = "advapi32")]
extern "system" {
    fn OpenProcessToken(
        process_handle: Handle,
        desired_access: u32,
        token_handle: *mut Handle,
    ) -> Bool;
    fn GetTokenInformation(
        token_handle: Handle,
        token_information_class: u32,
        token_information: *mut c_void,
        token_information_length: u32,
        return_length: *mut u32,
    ) -> Bool;
    fn IsValidSid(p_sid: *const c_void) -> Bool;
    fn GetLengthSid(p_sid: *const c_void) -> u32;
    fn ConvertSidToStringSidW(sid: *const c_void, string_sid: *mut *mut u16) -> Bool;
    fn InitializeSecurityDescriptor(p_security_descriptor: *mut c_void, dw_revision: u32) -> Bool;
    fn SetSecurityDescriptorOwner(
        p_security_descriptor: *mut c_void,
        p_owner: *const c_void,
        b_owner_defaulted: Bool,
    ) -> Bool;
    fn InitializeAcl(p_acl: *mut c_void, n_acl_length: u32, dw_acl_revision: u32) -> Bool;
    fn AddAccessAllowedAce(
        p_acl: *mut c_void,
        dw_ace_revision: u32,
        access_mask: u32,
        p_sid: *const c_void,
    ) -> Bool;
    fn SetSecurityDescriptorDacl(
        p_security_descriptor: *mut c_void,
        b_dacl_present: Bool,
        p_dacl: *const c_void,
        b_dacl_defaulted: Bool,
    ) -> Bool;
    fn SetSecurityDescriptorControl(
        p_security_descriptor: *mut c_void,
        control_bits_of_interest: u16,
        control_bits_to_set: u16,
    ) -> Bool;
}

struct SyncHandle(Handle);

// SAFETY: Win32 kernel handles are process-global objects safe to share across threads
// while their lifetime is strictly controlled by Arc/ownership.
unsafe impl Send for SyncHandle {}
unsafe impl Sync for SyncHandle {}

impl SyncHandle {
    fn new(raw: Handle) -> Option<Self> {
        if raw.is_null() || raw == INVALID_HANDLE_VALUE {
            None
        } else {
            Some(Self(raw))
        }
    }

    fn raw(&self) -> Handle {
        self.0
    }
}

impl Drop for SyncHandle {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe {
                CloseHandle(self.0);
            }
            self.0 = null_mut();
        }
    }
}

fn create_manual_event() -> Result<SyncHandle, ()> {
    let raw = unsafe { CreateEventW(null(), 1, 0, null()) };
    SyncHandle::new(raw).ok_or(())
}

fn filetime_to_raw_ticks(ft: FileTime) -> u64 {
    let raw = ((ft.dw_high_date_time as u64) << 32) | (ft.dw_low_date_time as u64);
    raw.saturating_add(FILETIME_TO_DOTNET_TICKS)
}

fn utc_now_ticks() -> u64 {
    let mut ft = FileTime::default();
    unsafe {
        GetSystemTimeAsFileTime(&mut ft);
    }
    filetime_to_raw_ticks(ft)
}

fn to_wide_str(value: &str) -> Result<Vec<u16>, ()> {
    let mut wide: Vec<u16> = OsStr::new(value).encode_wide().collect();
    if wide.contains(&0) {
        return Err(());
    }
    wide.push(0);
    Ok(wide)
}

fn is_lower_hex(bytes: &[u8]) -> bool {
    bytes
        .iter()
        .all(|&b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn is_valid_pipe_name(name: &str) -> bool {
    if let Some(rest) = name.strip_prefix("trellis-daemon-v1-") {
        return rest.len() == 64 && is_lower_hex(rest.as_bytes());
    }
    if let Some(rest) = name.strip_prefix("crux-gui-lifecycle-") {
        let bytes = rest.as_bytes();
        return bytes.len() == 81
            && bytes[64] == b'-'
            && is_lower_hex(&bytes[..64])
            && is_lower_hex(&bytes[65..]);
    }
    false
}

fn token_user_sid_info(process_handle: Handle) -> Result<(String, Vec<u8>), ()> {
    let mut token_raw: Handle = null_mut();
    if unsafe { OpenProcessToken(process_handle, TOKEN_QUERY, &mut token_raw) } == 0 {
        return Err(());
    }
    let token = SyncHandle::new(token_raw).ok_or(())?;

    let mut needed: u32 = 0;
    unsafe {
        GetTokenInformation(token.raw(), TOKEN_USER_CLASS, null_mut(), 0, &mut needed);
    }
    if needed < size_of::<TokenUser>() as u32 || needed > 65_536 {
        return Err(());
    }
    let mut buf = vec![0u8; needed as usize];
    if unsafe {
        GetTokenInformation(
            token.raw(),
            TOKEN_USER_CLASS,
            buf.as_mut_ptr() as *mut c_void,
            needed,
            &mut needed,
        )
    } == 0
    {
        return Err(());
    }

    let token_user = unsafe { &*(buf.as_ptr() as *const TokenUser) };
    let sid_ptr = token_user.user.sid;
    if sid_ptr.is_null() || unsafe { IsValidSid(sid_ptr) } == 0 {
        return Err(());
    }
    let sid_len = unsafe { GetLengthSid(sid_ptr) } as usize;
    if !(8..=256).contains(&sid_len) {
        return Err(());
    }
    let sid_bytes = unsafe { std::slice::from_raw_parts(sid_ptr as *const u8, sid_len) }.to_vec();

    let mut str_ptr: *mut u16 = null_mut();
    if unsafe { ConvertSidToStringSidW(sid_ptr, &mut str_ptr) } == 0 || str_ptr.is_null() {
        return Err(());
    }
    let sid_str = unsafe {
        let mut len = 0usize;
        while *str_ptr.add(len) != 0 {
            len += 1;
        }
        let slice = std::slice::from_raw_parts(str_ptr, len);
        let parsed = String::from_utf16(slice).map_err(|_| ());
        LocalFree(str_ptr as *mut c_void);
        parsed
    }?;
    Ok((sid_str, sid_bytes))
}

fn create_private_pipe(name: &str, sid_bytes: &[u8], first: bool) -> Result<SyncHandle, ()> {
    let pipe_path = format!(r"\\.\pipe\{name}");
    let wide_path = to_wide_str(&pipe_path)?;

    let mut sd_storage = [0u64; 8];
    let sd_ptr = sd_storage.as_mut_ptr() as *mut c_void;
    if unsafe { InitializeSecurityDescriptor(sd_ptr, SECURITY_DESCRIPTOR_REVISION) } == 0 {
        return Err(());
    }
    if unsafe { SetSecurityDescriptorOwner(sd_ptr, sid_bytes.as_ptr() as *const c_void, 0) } == 0 {
        return Err(());
    }

    let acl_size = ((8 + 8 + sid_bytes.len() + 3) & !3).max(64);
    let mut acl_buf = vec![0u8; acl_size];
    let acl_ptr = acl_buf.as_mut_ptr() as *mut c_void;
    if unsafe { InitializeAcl(acl_ptr, acl_size as u32, ACL_REVISION) } == 0 {
        return Err(());
    }
    if unsafe {
        AddAccessAllowedAce(
            acl_ptr,
            ACL_REVISION,
            FILE_ALL_ACCESS,
            sid_bytes.as_ptr() as *const c_void,
        )
    } == 0
    {
        return Err(());
    }
    if unsafe { SetSecurityDescriptorDacl(sd_ptr, 1, acl_ptr, 0) } == 0 {
        return Err(());
    }
    if unsafe { SetSecurityDescriptorControl(sd_ptr, SE_DACL_PROTECTED, SE_DACL_PROTECTED) } == 0 {
        return Err(());
    }

    let mut sa = SecurityAttributes {
        n_length: size_of::<SecurityAttributes>() as u32,
        lp_security_descriptor: sd_ptr,
        b_inherit_handle: 0,
    };

    let open_mode = PIPE_ACCESS_DUPLEX
        | FILE_FLAG_OVERLAPPED
        | if first {
            FILE_FLAG_FIRST_PIPE_INSTANCE
        } else {
            0
        };

    let raw = unsafe {
        CreateNamedPipeW(
            wide_path.as_ptr(),
            open_mode,
            PIPE_REJECT_REMOTE_CLIENTS,
            PIPE_MAX_INSTANCES,
            PIPE_BUFFER_SIZE,
            PIPE_BUFFER_SIZE,
            0,
            &mut sa,
        )
    };
    SyncHandle::new(raw).ok_or(())
}

const B64_ENCODE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn base64_encode(input: &[u8]) -> String {
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    let mut i = 0;
    while i + 3 <= input.len() {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8) | (input[i + 2] as u32);
        out.push(B64_ENCODE[((n >> 18) & 0x3F) as usize] as char);
        out.push(B64_ENCODE[((n >> 12) & 0x3F) as usize] as char);
        out.push(B64_ENCODE[((n >> 6) & 0x3F) as usize] as char);
        out.push(B64_ENCODE[(n & 0x3F) as usize] as char);
        i += 3;
    }
    let rem = input.len() - i;
    if rem == 1 {
        let n = (input[i] as u32) << 16;
        out.push(B64_ENCODE[((n >> 18) & 0x3F) as usize] as char);
        out.push(B64_ENCODE[((n >> 12) & 0x3F) as usize] as char);
        out.push('=');
        out.push('=');
    } else if rem == 2 {
        let n = ((input[i] as u32) << 16) | ((input[i + 1] as u32) << 8);
        out.push(B64_ENCODE[((n >> 18) & 0x3F) as usize] as char);
        out.push(B64_ENCODE[((n >> 12) & 0x3F) as usize] as char);
        out.push(B64_ENCODE[((n >> 6) & 0x3F) as usize] as char);
        out.push('=');
    }
    out
}

fn b64_val(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'+' => Some(62),
        b'/' => Some(63),
        _ => None,
    }
}

fn base64_decode_strict(input: &str) -> Result<Vec<u8>, ()> {
    let bytes = input.as_bytes();
    if bytes.is_empty() || bytes.len() % 4 != 0 {
        return Err(());
    }
    let mut out = Vec::with_capacity((bytes.len() / 4) * 3);
    let chunks = bytes.chunks_exact(4);
    let last_idx = bytes.len() / 4 - 1;
    for (idx, chunk) in chunks.enumerate() {
        let a = b64_val(chunk[0]).ok_or(())?;
        let b = b64_val(chunk[1]).ok_or(())?;
        if chunk[2] == b'=' {
            if idx != last_idx || chunk[3] != b'=' || (b & 0x0F) != 0 {
                return Err(());
            }
            out.push((a << 2) | (b >> 4));
        } else if chunk[3] == b'=' {
            if idx != last_idx {
                return Err(());
            }
            let c = b64_val(chunk[2]).ok_or(())?;
            if (c & 0x03) != 0 {
                return Err(());
            }
            out.push((a << 2) | (b >> 4));
            out.push((b << 4) | (c >> 2));
        } else {
            let c = b64_val(chunk[2]).ok_or(())?;
            let d = b64_val(chunk[3]).ok_or(())?;
            out.push((a << 2) | (b >> 4));
            out.push((b << 4) | (c >> 2));
            out.push((c << 6) | d);
        }
    }
    Ok(out)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Owner {
    pid: i32,
    started_at: String,
    user_id: String,
    executable: String,
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum BridgeEvent<'a> {
    Ready,
    Fatal,
    Connected {
        id: i32,
        #[serde(rename = "clientPid")]
        client_pid: u32,
        owner: &'a Owner,
    },
    Frame {
        id: i32,
        data: &'a str,
    },
    Closed {
        id: i32,
    },
}

struct SlotSemaphore {
    permits: Mutex<usize>,
    cv: Condvar,
}

impl SlotSemaphore {
    fn new(max: usize) -> Self {
        Self {
            permits: Mutex::new(max),
            cv: Condvar::new(),
        }
    }

    fn acquire(&self, closing: &AtomicBool) -> bool {
        let mut count = self.permits.lock().unwrap();
        while *count == 0 {
            if closing.load(Ordering::Acquire) {
                return false;
            }
            count = self.cv.wait(count).unwrap();
        }
        if closing.load(Ordering::Acquire) {
            return false;
        }
        *count -= 1;
        true
    }

    fn release(&self) {
        let mut count = self.permits.lock().unwrap();
        *count += 1;
        self.cv.notify_one();
    }

    fn wake_all(&self) {
        let _guard = self.permits.lock().unwrap();
        self.cv.notify_all();
    }
}

struct OutgoingQueue {
    frames: VecDeque<Vec<u8>>,
    queued_bytes: usize,
    queued_frames: usize,
    writer_started: bool,
}

struct Peer {
    pipe: SyncHandle,
    process: SyncHandle,
    close_event: SyncHandle,
    owner: Owner,
    disposed: AtomicBool,
    queue: Mutex<OutgoingQueue>,
    queue_cv: Condvar,
}

impl Peer {
    fn verify_and_create(
        pipe: SyncHandle,
        client_pid: u32,
        connected_at: u64,
        expected_sid: &str,
    ) -> Result<Self, ()> {
        let raw_proc = unsafe {
            OpenProcess(
                SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION,
                0,
                client_pid,
            )
        };
        let process = SyncHandle::new(raw_proc).ok_or(())?;

        let mut created = FileTime::default();
        let mut exited = FileTime::default();
        let mut kernel = FileTime::default();
        let mut user = FileTime::default();
        if unsafe {
            GetProcessTimes(
                process.raw(),
                &mut created,
                &mut exited,
                &mut kernel,
                &mut user,
            )
        } == 0
        {
            return Err(());
        }
        let raw_ticks = filetime_to_raw_ticks(created);
        if raw_ticks > connected_at {
            return Err(());
        }
        let ticks = (raw_ticks / 10) * 10;

        let mut img_len: u32 = 32_768;
        let mut img_buf = vec![0u16; img_len as usize];
        if unsafe {
            QueryFullProcessImageNameW(process.raw(), 0, img_buf.as_mut_ptr(), &mut img_len)
        } == 0
            || img_len == 0
        {
            return Err(());
        }
        let executable = String::from_utf16(&img_buf[..img_len as usize]).map_err(|_| ())?;

        let (sid, _) = token_user_sid_info(process.raw())?;
        if sid != expected_sid {
            return Err(());
        }
        if unsafe { WaitForSingleObject(process.raw(), 0) } != WAIT_TIMEOUT {
            return Err(());
        }

        let pid_i32 = i32::try_from(client_pid).map_err(|_| ())?;
        let close_event = create_manual_event()?;

        Ok(Self {
            pipe,
            process,
            close_event,
            owner: Owner {
                pid: pid_i32,
                started_at: ticks.to_string(),
                user_id: sid,
                executable,
            },
            disposed: AtomicBool::new(false),
            queue: Mutex::new(OutgoingQueue {
                frames: VecDeque::new(),
                queued_bytes: 0,
                queued_frames: 0,
                writer_started: false,
            }),
            queue_cv: Condvar::new(),
        })
    }

    fn alive(&self) -> bool {
        if self.disposed.load(Ordering::Acquire) {
            return false;
        }
        unsafe { WaitForSingleObject(self.process.raw(), 0) == WAIT_TIMEOUT }
    }

    fn dispose(&self, state: &ServerState) {
        if self.disposed.swap(true, Ordering::AcqRel) {
            return;
        }
        unsafe {
            SetEvent(self.close_event.raw());
            CancelIoEx(self.pipe.raw(), null());
        }
        let mut q = self.queue.lock().unwrap();
        while let Some(frame) = q.frames.pop_front() {
            q.queued_bytes = q.queued_bytes.saturating_sub(frame.len());
            q.queued_frames = q.queued_frames.saturating_sub(1);
            state
                .total_queued_bytes
                .fetch_sub(frame.len(), Ordering::AcqRel);
        }
        self.queue_cv.notify_all();
    }

    fn enqueue(self: &Arc<Self>, state: &Arc<ServerState>, frame: Vec<u8>) -> bool {
        let mut q = self.queue.lock().unwrap();
        if !self.alive()
            || q.queued_frames >= MAX_PEER_QUEUED_FRAMES
            || q.queued_bytes.saturating_add(frame.len()) > MAX_PEER_QUEUED_BYTES
        {
            return false;
        }
        let prev = state
            .total_queued_bytes
            .fetch_add(frame.len(), Ordering::AcqRel);
        if prev.saturating_add(frame.len()) > MAX_TOTAL_QUEUED_BYTES {
            state
                .total_queued_bytes
                .fetch_sub(frame.len(), Ordering::AcqRel);
            return false;
        }
        q.queued_bytes += frame.len();
        q.queued_frames += 1;
        q.frames.push_back(frame);
        let should_spawn = !q.writer_started;
        if should_spawn {
            q.writer_started = true;
        }
        self.queue_cv.notify_one();
        drop(q);

        if should_spawn {
            let peer_clone = Arc::clone(self);
            let state_clone = Arc::clone(state);
            if thread::Builder::new()
                .spawn(move || writer_loop(peer_clone, state_clone))
                .is_err()
            {
                self.dispose(state);
                return false;
            }
        }
        true
    }
}

impl Drop for Peer {
    fn drop(&mut self) {
        unsafe {
            DisconnectNamedPipe(self.pipe.raw());
        }
    }
}

struct ServerState {
    closing: AtomicBool,
    shutdown_event: SyncHandle,
    next_id: AtomicU32,
    total_queued_bytes: AtomicUsize,
    slots: SlotSemaphore,
    clients: Mutex<HashMap<i32, Arc<Peer>>>,
    output_lock: Mutex<()>,
    current_user_sid: String,
    current_user_sid_bytes: Vec<u8>,
}

impl ServerState {
    fn emit(&self, event: &BridgeEvent<'_>) {
        let Ok(mut payload) = serde_json::to_vec(event) else {
            return;
        };
        payload.push(b'\n');
        let _guard = self.output_lock.lock().unwrap();
        let mut stdout = io::stdout().lock();
        let _ = stdout.write_all(&payload);
        let _ = stdout.flush();
    }
}

fn read_exact_overlapped(peer: &Peer, event: &SyncHandle, buf: &mut [u8]) -> bool {
    let mut offset = 0usize;
    while offset < buf.len() {
        if !peer.alive() {
            return false;
        }
        unsafe {
            ResetEvent(event.raw());
        }
        let mut ov: Overlapped = unsafe { zeroed() };
        ov.h_event = event.raw();

        let remaining = (buf.len() - offset) as u32;
        let ok = unsafe {
            ReadFile(
                peer.pipe.raw(),
                buf.as_mut_ptr().add(offset) as *mut c_void,
                remaining,
                null_mut(),
                &mut ov,
            )
        };
        let mut transferred: u32 = 0;
        if ok != 0 {
            if unsafe { GetOverlappedResult(peer.pipe.raw(), &mut ov, &mut transferred, 1) } == 0
                || transferred == 0
            {
                return false;
            }
            offset += transferred as usize;
            continue;
        }

        let err = unsafe { GetLastError() };
        if err != ERROR_IO_PENDING {
            return false;
        }

        let handles = [event.raw(), peer.process.raw(), peer.close_event.raw()];
        let wait = unsafe { WaitForMultipleObjects(3, handles.as_ptr(), 0, INFINITE) };
        if wait == WAIT_OBJECT_0 {
            if unsafe { GetOverlappedResult(peer.pipe.raw(), &mut ov, &mut transferred, 1) } == 0
                || transferred == 0
            {
                return false;
            }
            offset += transferred as usize;
        } else {
            // Cancel and drain the overlapped request before freeing stack `ov` and `buf`.
            unsafe {
                CancelIoEx(peer.pipe.raw(), &ov);
                let _ = GetOverlappedResult(peer.pipe.raw(), &mut ov, &mut transferred, 1);
            }
            return false;
        }
    }
    true
}

fn write_all_overlapped(peer: &Peer, event: &SyncHandle, data: &[u8], timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    let mut offset = 0usize;
    while offset < data.len() {
        if !peer.alive() {
            return false;
        }
        let now = Instant::now();
        if now >= deadline {
            return false;
        }
        let remaining_ms = deadline
            .saturating_duration_since(now)
            .as_millis()
            .min(u32::MAX as u128 - 1) as u32;

        unsafe {
            ResetEvent(event.raw());
        }
        let mut ov: Overlapped = unsafe { zeroed() };
        ov.h_event = event.raw();

        let chunk = (data.len() - offset) as u32;
        let ok = unsafe {
            WriteFile(
                peer.pipe.raw(),
                data.as_ptr().add(offset) as *const c_void,
                chunk,
                null_mut(),
                &mut ov,
            )
        };
        let mut transferred: u32 = 0;
        if ok != 0 {
            if unsafe { GetOverlappedResult(peer.pipe.raw(), &mut ov, &mut transferred, 1) } == 0
                || transferred == 0
            {
                return false;
            }
            offset += transferred as usize;
            continue;
        }

        let err = unsafe { GetLastError() };
        if err != ERROR_IO_PENDING {
            return false;
        }

        let handles = [event.raw(), peer.process.raw(), peer.close_event.raw()];
        let wait = unsafe { WaitForMultipleObjects(3, handles.as_ptr(), 0, remaining_ms) };
        if wait == WAIT_OBJECT_0 {
            if unsafe { GetOverlappedResult(peer.pipe.raw(), &mut ov, &mut transferred, 1) } == 0
                || transferred == 0
            {
                return false;
            }
            offset += transferred as usize;
        } else {
            unsafe {
                CancelIoEx(peer.pipe.raw(), &ov);
                let _ = GetOverlappedResult(peer.pipe.raw(), &mut ov, &mut transferred, 1);
            }
            return false;
        }
    }
    true
}

fn writer_loop(peer: Arc<Peer>, state: Arc<ServerState>) {
    let Ok(write_event) = create_manual_event() else {
        peer.dispose(&state);
        return;
    };
    loop {
        let frame = {
            let mut q = peer.queue.lock().unwrap();
            while q.frames.is_empty() && !peer.disposed.load(Ordering::Acquire) {
                q = peer.queue_cv.wait(q).unwrap();
            }
            if peer.disposed.load(Ordering::Acquire) {
                return;
            }
            q.frames.pop_front()
        };
        let Some(frame) = frame else {
            continue;
        };
        let frame_len = frame.len();
        let ok = write_all_overlapped(&peer, &write_event, &frame, WRITE_TIMEOUT);
        {
            let mut q = peer.queue.lock().unwrap();
            q.queued_bytes = q.queued_bytes.saturating_sub(frame_len);
            q.queued_frames = q.queued_frames.saturating_sub(1);
            state
                .total_queued_bytes
                .fetch_sub(frame_len, Ordering::AcqRel);
        }
        if !ok {
            peer.dispose(&state);
            return;
        }
    }
}

fn read_client_loop(id: i32, peer: Arc<Peer>, state: Arc<ServerState>) {
    if let Ok(read_event) = create_manual_event() {
        while !state.closing.load(Ordering::Acquire) {
            let mut header = [0u8; 4];
            if !read_exact_overlapped(&peer, &read_event, &mut header) {
                break;
            }
            let size = u32::from_be_bytes(header) as usize;
            if size < 1 || size > MAX_FRAME_BYTES {
                break;
            }
            let mut body = vec![0u8; size];
            if !read_exact_overlapped(&peer, &read_event, &mut body) || !peer.alive() {
                break;
            }
            let encoded = base64_encode(&body);
            state.emit(&BridgeEvent::Frame { id, data: &encoded });
        }
    }

    state.clients.lock().unwrap().remove(&id);
    peer.dispose(&state);
    state.slots.release();
    if !state.closing.load(Ordering::Acquire) {
        state.emit(&BridgeEvent::Closed { id });
    }
}

fn accept_loop(name: String, state: Arc<ServerState>) {
    let Ok(connect_event) = create_manual_event() else {
        if !state.closing.load(Ordering::Acquire) {
            state.emit(&BridgeEvent::Fatal);
        }
        return;
    };

    let mut ready_emitted = false;
    while !state.closing.load(Ordering::Acquire) {
        if !state.slots.acquire(&state.closing) {
            break;
        }
        let pipe = match create_private_pipe(&name, &state.current_user_sid_bytes, !ready_emitted) {
            Ok(handle) => handle,
            Err(()) => {
                state.slots.release();
                if !state.closing.load(Ordering::Acquire) {
                    state.emit(&BridgeEvent::Fatal);
                }
                return;
            }
        };

        if !ready_emitted {
            state.emit(&BridgeEvent::Ready);
            ready_emitted = true;
        }

        unsafe {
            ResetEvent(connect_event.raw());
        }
        let mut ov: Overlapped = unsafe { zeroed() };
        ov.h_event = connect_event.raw();
        let connected = unsafe { ConnectNamedPipe(pipe.raw(), &mut ov) };
        if connected == 0 {
            let err = unsafe { GetLastError() };
            if err == ERROR_IO_PENDING {
                let handles = [connect_event.raw(), state.shutdown_event.raw()];
                let wait = unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, INFINITE) };
                if wait == WAIT_OBJECT_0 {
                    let mut dummy: u32 = 0;
                    if unsafe { GetOverlappedResult(pipe.raw(), &mut ov, &mut dummy, 1) } == 0 {
                        state.slots.release();
                        if !state.closing.load(Ordering::Acquire) {
                            state.emit(&BridgeEvent::Fatal);
                        }
                        return;
                    }
                } else {
                    unsafe {
                        CancelIoEx(pipe.raw(), &ov);
                        let mut dummy: u32 = 0;
                        let _ = GetOverlappedResult(pipe.raw(), &mut ov, &mut dummy, 1);
                    }
                    state.slots.release();
                    return;
                }
            } else if err != ERROR_PIPE_CONNECTED {
                state.slots.release();
                if !state.closing.load(Ordering::Acquire) {
                    state.emit(&BridgeEvent::Fatal);
                }
                return;
            }
        }

        let connected_at = utc_now_ticks();
        if state.closing.load(Ordering::Acquire) {
            state.slots.release();
            return;
        }

        let mut client_pid: u32 = 0;
        let pid_ok = unsafe { GetNamedPipeClientProcessId(pipe.raw(), &mut client_pid) };
        if pid_ok == 0 || client_pid == 0 {
            state.slots.release();
            continue;
        }

        let peer = match Peer::verify_and_create(
            pipe,
            client_pid,
            connected_at,
            &state.current_user_sid,
        ) {
            Ok(p) => Arc::new(p),
            Err(()) => {
                state.slots.release();
                continue;
            }
        };

        let id = (state.next_id.fetch_add(1, Ordering::AcqRel) + 1) as i32;
        state.clients.lock().unwrap().insert(id, Arc::clone(&peer));
        state.emit(&BridgeEvent::Connected {
            id,
            client_pid,
            owner: &peer.owner,
        });

        let reader_peer = Arc::clone(&peer);
        let reader_state = Arc::clone(&state);
        if thread::Builder::new()
            .spawn(move || read_client_loop(id, reader_peer, reader_state))
            .is_err()
        {
            state.clients.lock().unwrap().remove(&id);
            peer.dispose(&state);
            state.slots.release();
            state.emit(&BridgeEvent::Closed { id });
        }
    }
}

enum LineRead {
    Line(String),
    Eof,
    TooLong,
    Error,
}

fn read_bounded_line<R: BufRead>(reader: &mut R, max_bytes: usize) -> LineRead {
    let mut buf = Vec::with_capacity(256);
    loop {
        let available = match reader.fill_buf() {
            Ok(slice) => slice,
            Err(_) => return LineRead::Error,
        };
        if available.is_empty() {
            if buf.is_empty() {
                return LineRead::Eof;
            }
            break;
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            let chunk = &available[..pos];
            if buf.len() + chunk.len() > max_bytes {
                reader.consume(pos + 1);
                return LineRead::TooLong;
            }
            buf.extend_from_slice(chunk);
            reader.consume(pos + 1);
            break;
        }
        let len = available.len();
        if buf.len() + len > max_bytes {
            reader.consume(len);
            return LineRead::TooLong;
        }
        buf.extend_from_slice(available);
        reader.consume(len);
    }
    if buf.last() == Some(&b'\r') {
        buf.pop();
    }
    match String::from_utf8(buf) {
        Ok(s) => LineRead::Line(s),
        Err(_) => LineRead::Error,
    }
}

enum InboundCommand {
    Close { id: i32 },
    Data { id: i32, data: String },
}

fn parse_inbound_command(line: &str) -> Result<InboundCommand, ()> {
    let clean = line.strip_prefix('\u{feff}').unwrap_or(line).trim();
    let parsed: Value = serde_json::from_str(clean).map_err(|_| ())?;
    let obj = parsed.as_object().ok_or(())?;
    if obj.len() != 2 {
        return Err(());
    }
    let id_i64 = obj.get("id").and_then(Value::as_i64).ok_or(())?;
    if id_i64 < 0 {
        return Err(());
    }
    let id = i32::try_from(id_i64).map_err(|_| ())?;

    if let Some(close_val) = obj.get("close") {
        if close_val.as_bool() == Some(true) {
            return Ok(InboundCommand::Close { id });
        }
        return Err(());
    }
    if let Some(data_val) = obj.get("data") {
        let data = data_val.as_str().ok_or(())?;
        if data.is_empty() {
            return Err(());
        }
        return Ok(InboundCommand::Data {
            id,
            data: data.to_string(),
        });
    }
    Err(())
}

fn shutdown_and_exit(state: &ServerState) -> ! {
    state.closing.store(true, Ordering::Release);
    unsafe {
        SetEvent(state.shutdown_event.raw());
    }
    state.slots.wake_all();
    let peers: Vec<Arc<Peer>> = state.clients.lock().unwrap().values().cloned().collect();
    for peer in peers {
        peer.dispose(state);
    }
    // Ensure any in-flight stdout write finishes before exiting.
    let _guard = state.output_lock.lock().unwrap();
    let _ = io::stdout().flush();
    unsafe {
        TerminateProcess(GetCurrentProcess(), 0);
    }
    std::process::exit(0);
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.len() != 1 || !is_valid_pipe_name(&args[0]) {
        std::process::exit(EXIT_FAILURE_CODE);
    }
    let pipe_name = args[0].clone();

    let Ok((current_user_sid, current_user_sid_bytes)) =
        token_user_sid_info(unsafe { GetCurrentProcess() })
    else {
        std::process::exit(EXIT_FAILURE_CODE);
    };
    let Ok(shutdown_event) = create_manual_event() else {
        std::process::exit(EXIT_FAILURE_CODE);
    };

    let state = Arc::new(ServerState {
        closing: AtomicBool::new(false),
        shutdown_event,
        next_id: AtomicU32::new(0),
        total_queued_bytes: AtomicUsize::new(0),
        slots: SlotSemaphore::new(MAX_CONNECTIONS),
        clients: Mutex::new(HashMap::new()),
        output_lock: Mutex::new(()),
        current_user_sid,
        current_user_sid_bytes,
    });

    let accept_state = Arc::clone(&state);
    if thread::Builder::new()
        .spawn(move || accept_loop(pipe_name, accept_state))
        .is_err()
    {
        state.emit(&BridgeEvent::Fatal);
        shutdown_and_exit(&state);
    }

    let stdin = io::stdin();
    let mut reader = BufReader::new(stdin.lock());
    loop {
        match read_bounded_line(&mut reader, MAX_STDIN_LINE_BYTES) {
            LineRead::Eof | LineRead::TooLong => break,
            LineRead::Error => {
                state.emit(&BridgeEvent::Fatal);
                break;
            }
            LineRead::Line(line) => {
                if line.is_empty() {
                    continue;
                }
                match parse_inbound_command(&line) {
                    Ok(InboundCommand::Close { id }) => {
                        let peer = state.clients.lock().unwrap().get(&id).cloned();
                        if let Some(peer) = peer {
                            peer.dispose(&state);
                        }
                    }
                    Ok(InboundCommand::Data { id, data }) => {
                        let peer = state.clients.lock().unwrap().get(&id).cloned();
                        let Some(peer) = peer else {
                            continue;
                        };
                        if !peer.alive() {
                            peer.dispose(&state);
                            continue;
                        }
                        let Ok(decoded) = base64_decode_strict(&data) else {
                            state.emit(&BridgeEvent::Fatal);
                            break;
                        };
                        if decoded.is_empty() || decoded.len() > MAX_FRAME_BYTES {
                            break;
                        }
                        let mut frame = Vec::with_capacity(4 + decoded.len());
                        frame.extend_from_slice(&(decoded.len() as u32).to_be_bytes());
                        frame.extend_from_slice(&decoded);
                        if !peer.enqueue(&state, frame) {
                            peer.dispose(&state);
                        }
                    }
                    Err(()) => {
                        state.emit(&BridgeEvent::Fatal);
                        break;
                    }
                }
            }
        }
    }

    shutdown_and_exit(&state);
}
