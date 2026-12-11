#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

#[cfg(not(windows))]
compile_error!("crux-guardian is Windows-only");

use serde::Serialize;
use serde_json::Value;
use std::ffi::{c_void, OsStr, OsString};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::mem::{size_of, zeroed};
use std::os::windows::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

type Handle = *mut c_void;
type Bool = i32;

const INVALID_HANDLE_VALUE: Handle = -1isize as Handle;
const INVALID_FILE_ATTRIBUTES: u32 = u32::MAX;
const FILE_ATTRIBUTE_DIRECTORY: u32 = 0x0000_0010;
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
const OPEN_EXISTING: u32 = 3;
const FILE_SHARE_ALL: u32 = 0x0000_0007;

const PROCESS_TERMINATE: u32 = 0x0000_0001;
const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x0000_1000;
const SYNCHRONIZE: u32 = 0x0010_0000;
const TOKEN_QUERY: u32 = 0x0000_0008;
const TOKEN_USER_CLASS: u32 = 1;

const WAIT_OBJECT_0: u32 = 0x0000_0000;
const WAIT_TIMEOUT: u32 = 0x0000_0102;
const INFINITE: u32 = 0xFFFF_FFFF;

const ERROR_INVALID_PARAMETER: u32 = 87;
const ERROR_ALREADY_EXISTS: u32 = 183;
const ERROR_NOT_FOUND: u32 = 1168;
const ERROR_ACCESS_DENIED: u32 = 5;

const CREATE_SUSPENDED: u32 = 0x0000_0004;
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
const EXTENDED_STARTUPINFO_PRESENT: u32 = 0x0008_0000;
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const STARTF_USESHOWWINDOW: u32 = 0x0000_0001;

const PROC_THREAD_ATTRIBUTE_JOB_LIST: usize = 0x0002_000D;
const JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION_CLASS: u32 = 1;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: u32 = 9;
const JOB_OBJECT_LIMIT_BREAKAWAY_OK: u32 = 0x0000_0800;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

/// Offset from Windows FILETIME epoch (1601-01-01) to .NET DateTime UTC ticks (0001-01-01).
const FILETIME_TO_DOTNET_TICKS: u64 = 504_911_232_000_000_000;
const MAX_RECORD_BYTES: u64 = 1_048_576;
const EXIT_FAILURE_CODE: i32 = 71;

static TEMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[repr(C)]
#[derive(Clone, Copy, Default)]
struct FileTime {
    dw_low_date_time: u32,
    dw_high_date_time: u32,
}

#[repr(C)]
struct StartupInfoW {
    cb: u32,
    lp_reserved: *mut u16,
    lp_desktop: *mut u16,
    lp_title: *mut u16,
    dw_x: u32,
    dw_y: u32,
    dw_x_size: u32,
    dw_y_size: u32,
    dw_x_count_chars: u32,
    dw_y_count_chars: u32,
    dw_fill_attribute: u32,
    dw_flags: u32,
    w_show_window: u16,
    cb_reserved2: u16,
    lp_reserved2: *mut u8,
    h_std_input: Handle,
    h_std_output: Handle,
    h_std_error: Handle,
}

#[repr(C)]
struct StartupInfoExW {
    startup_info: StartupInfoW,
    lp_attribute_list: *mut c_void,
}

#[repr(C)]
struct ProcessInformation {
    h_process: Handle,
    h_thread: Handle,
    dw_process_id: u32,
    dw_thread_id: u32,
}

#[repr(C)]
struct JobObjectBasicLimitInformation {
    per_process_user_time_limit: i64,
    per_job_user_time_limit: i64,
    limit_flags: u32,
    minimum_working_set_size: usize,
    maximum_working_set_size: usize,
    active_process_limit: u32,
    affinity: usize,
    priority_class: u32,
    scheduling_class: u32,
}

#[repr(C)]
struct IoCounters {
    read_operation_count: u64,
    write_operation_count: u64,
    other_operation_count: u64,
    read_transfer_count: u64,
    write_transfer_count: u64,
    other_transfer_count: u64,
}

#[repr(C)]
struct JobObjectExtendedLimitInformation {
    basic_limit_information: JobObjectBasicLimitInformation,
    io_info: IoCounters,
    process_memory_limit: usize,
    job_memory_limit: usize,
    peak_process_memory_used: usize,
    peak_job_memory_used: usize,
}

#[repr(C)]
struct JobObjectBasicAccountingInformation {
    total_user_time: i64,
    total_kernel_time: i64,
    this_period_total_user_time: i64,
    this_period_total_kernel_time: i64,
    total_page_fault_count: u32,
    total_processes: u32,
    active_processes: u32,
    total_terminated_processes: u32,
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
    fn GetCurrentProcessId() -> u32;
    fn CloseHandle(handle: Handle) -> Bool;
    fn LocalFree(hmem: *mut c_void) -> *mut c_void;
    fn GetFileAttributesW(lp_file_name: *const u16) -> u32;
    fn CreateFileW(
        lp_file_name: *const u16,
        dw_desired_access: u32,
        dw_share_mode: u32,
        lp_security_attributes: *const c_void,
        dw_creation_disposition: u32,
        dw_flags_and_attributes: u32,
        h_template_file: Handle,
    ) -> Handle;
    fn GetFinalPathNameByHandleW(
        h_file: Handle,
        lpsz_file_path: *mut u16,
        cch_file_path: u32,
        dw_flags: u32,
    ) -> u32;
    fn MoveFileExW(
        lp_existing_file_name: *const u16,
        lp_new_file_name: *const u16,
        dw_flags: u32,
    ) -> Bool;
    fn OpenProcess(dw_desired_access: u32, b_inherit_handle: Bool, dw_process_id: u32) -> Handle;
    fn GetProcessTimes(
        h_process: Handle,
        lp_creation_time: *mut FileTime,
        lp_exit_time: *mut FileTime,
        lp_kernel_time: *mut FileTime,
        lp_user_time: *mut FileTime,
    ) -> Bool;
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
    fn ResumeThread(h_thread: Handle) -> u32;
    fn CreateJobObjectW(lp_job_attributes: *const c_void, lp_name: *const u16) -> Handle;
    fn SetInformationJobObject(
        h_job: Handle,
        job_object_information_class: u32,
        lp_job_object_information: *const c_void,
        cb_job_object_information_length: u32,
    ) -> Bool;
    fn QueryInformationJobObject(
        h_job: Handle,
        job_object_information_class: u32,
        lp_job_object_information: *mut c_void,
        cb_job_object_information_length: u32,
        lp_return_length: *mut u32,
    ) -> Bool;
    fn TerminateJobObject(h_job: Handle, u_exit_code: u32) -> Bool;
    fn InitializeProcThreadAttributeList(
        lp_attribute_list: *mut c_void,
        dw_attribute_count: u32,
        dw_flags: u32,
        lp_size: *mut usize,
    ) -> Bool;
    fn UpdateProcThreadAttribute(
        lp_attribute_list: *mut c_void,
        dw_flags: u32,
        attribute: usize,
        lp_value: *mut c_void,
        cb_size: usize,
        lp_previous_value: *mut c_void,
        lp_return_size: *mut usize,
    ) -> Bool;
    fn DeleteProcThreadAttributeList(lp_attribute_list: *mut c_void);
    fn CreateProcessW(
        lp_application_name: *const u16,
        lp_command_line: *mut u16,
        lp_process_attributes: *const c_void,
        lp_thread_attributes: *const c_void,
        b_inherit_handles: Bool,
        dw_creation_flags: u32,
        lp_environment: *const c_void,
        lp_current_directory: *const u16,
        lp_startup_info: *mut StartupInfoExW,
        lp_process_information: *mut ProcessInformation,
    ) -> Bool;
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
    fn ConvertSidToStringSidW(sid: *const c_void, string_sid: *mut *mut u16) -> Bool;
}

#[derive(Debug)]
enum GuardianError {
    Win32 { code: u32 },
    Logic(&'static str),
}

impl GuardianError {
    fn last_win32() -> Self {
        let code = unsafe { GetLastError() };
        Self::Win32 { code }
    }
}

struct OwnedHandle(Handle);

impl OwnedHandle {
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

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
            unsafe {
                CloseHandle(self.0);
            }
            self.0 = null_mut();
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Owner {
    pid: i32,
    started_at: String,
    user_id: String,
    executable: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ProofRecord<'a> {
    version: i32,
    nonce: &'a str,
    job_name: &'a str,
    identity: &'a Value,
    root: &'a Owner,
    guardian: &'a Owner,
    #[serde(skip_serializing_if = "Option::is_none")]
    controller: Option<&'a Owner>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ExitRecord<'a> {
    version: i32,
    nonce: &'a str,
    root: &'a Owner,
    cleaned: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FailureDiagnostic {
    code: &'static str,
    phase: &'static str,
    reason: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    native_error: Option<u32>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FailureRecord {
    version: i32,
    code: &'static str,
    diagnostic: FailureDiagnostic,
}

fn to_wide_os(value: &OsStr) -> Result<Vec<u16>, GuardianError> {
    let mut wide: Vec<u16> = value.encode_wide().collect();
    if wide.contains(&0) {
        return Err(GuardianError::Logic("invalid-argument"));
    }
    wide.push(0);
    Ok(wide)
}

fn to_wide_str(value: &str) -> Result<Vec<u16>, GuardianError> {
    to_wide_os(OsStr::new(value))
}

fn filetime_to_ticks_trunc10(ft: FileTime) -> u64 {
    let raw = ((ft.dw_high_date_time as u64) << 32) | (ft.dw_low_date_time as u64);
    let dotnet = raw.saturating_add(FILETIME_TO_DOTNET_TICKS);
    (dotnet / 10) * 10
}

fn parse_uuid(raw: &str) -> Result<String, GuardianError> {
    let trimmed = raw.trim();
    let bytes = trimmed.as_bytes();
    if bytes.len() != 36 {
        return Err(GuardianError::Logic("launch-scope"));
    }
    for (idx, &b) in bytes.iter().enumerate() {
        if idx == 8 || idx == 13 || idx == 18 || idx == 23 {
            if b != b'-' {
                return Err(GuardianError::Logic("launch-scope"));
            }
        } else if !b.is_ascii_hexdigit() {
            return Err(GuardianError::Logic("launch-scope"));
        }
    }
    Ok(trimmed.to_ascii_lowercase())
}

fn same_birth(a: &str, b: &str) -> Result<bool, GuardianError> {
    let av = a
        .parse::<i64>()
        .map_err(|_| GuardianError::Logic("identity-changed"))?;
    let bv = b
        .parse::<i64>()
        .map_err(|_| GuardianError::Logic("identity-changed"))?;
    Ok(av / 10 == bv / 10)
}

fn token_user_sid(process_handle: Handle) -> Result<String, GuardianError> {
    let mut token_raw: Handle = null_mut();
    let ok = unsafe { OpenProcessToken(process_handle, TOKEN_QUERY, &mut token_raw) };
    if ok == 0 {
        return Err(GuardianError::last_win32());
    }
    let token = OwnedHandle::new(token_raw).ok_or(GuardianError::Logic("process-user"))?;

    let mut needed: u32 = 0;
    unsafe {
        GetTokenInformation(token.raw(), TOKEN_USER_CLASS, null_mut(), 0, &mut needed);
    }
    if needed < size_of::<TokenUser>() as u32 || needed > 65_536 {
        return Err(GuardianError::last_win32());
    }
    let mut buf = vec![0u8; needed as usize];
    let ok = unsafe {
        GetTokenInformation(
            token.raw(),
            TOKEN_USER_CLASS,
            buf.as_mut_ptr() as *mut c_void,
            needed,
            &mut needed,
        )
    };
    if ok == 0 {
        return Err(GuardianError::last_win32());
    }

    let token_user = unsafe { &*(buf.as_ptr() as *const TokenUser) };
    if token_user.user.sid.is_null() {
        return Err(GuardianError::Logic("process-user"));
    }

    let mut str_ptr: *mut u16 = null_mut();
    let ok = unsafe { ConvertSidToStringSidW(token_user.user.sid, &mut str_ptr) };
    if ok == 0 || str_ptr.is_null() {
        return Err(GuardianError::last_win32());
    }
    let sid_result = unsafe {
        let mut len = 0usize;
        while *str_ptr.add(len) != 0 {
            len += 1;
        }
        let slice = std::slice::from_raw_parts(str_ptr, len);
        let parsed = String::from_utf16(slice).map_err(|_| GuardianError::Logic("process-user"));
        LocalFree(str_ptr as *mut c_void);
        parsed
    };
    sid_result
}

fn current_user_sid() -> Result<String, GuardianError> {
    token_user_sid(unsafe { GetCurrentProcess() })
}

fn query_process_identity(process_handle: Handle, pid: u32) -> Result<Owner, GuardianError> {
    let mut created = FileTime::default();
    let mut exited = FileTime::default();
    let mut kernel = FileTime::default();
    let mut user = FileTime::default();
    let ok = unsafe {
        GetProcessTimes(
            process_handle,
            &mut created,
            &mut exited,
            &mut kernel,
            &mut user,
        )
    };
    if ok == 0 {
        return Err(GuardianError::last_win32());
    }

    let mut image_len: u32 = 32_768;
    let mut image_buf = vec![0u16; image_len as usize];
    let ok = unsafe {
        QueryFullProcessImageNameW(process_handle, 0, image_buf.as_mut_ptr(), &mut image_len)
    };
    if ok == 0 || image_len == 0 {
        return Err(GuardianError::last_win32());
    }
    let executable = String::from_utf16(&image_buf[..image_len as usize])
        .map_err(|_| GuardianError::Logic("process-image"))?;
    let user_id = token_user_sid(process_handle)?;
    let pid_i32 = i32::try_from(pid).map_err(|_| GuardianError::Logic("process-pid"))?;

    Ok(Owner {
        pid: pid_i32,
        started_at: filetime_to_ticks_trunc10(created).to_string(),
        user_id,
        executable,
    })
}

fn canonical_path(path: &str) -> Result<String, GuardianError> {
    let wide = to_wide_str(path)?;
    let raw = unsafe {
        CreateFileW(
            wide.as_ptr(),
            0,
            FILE_SHARE_ALL,
            null(),
            OPEN_EXISTING,
            FILE_FLAG_BACKUP_SEMANTICS,
            null_mut(),
        )
    };
    let handle = OwnedHandle::new(raw).ok_or_else(GuardianError::last_win32)?;
    let mut buf = vec![0u16; 32_768];
    let len = unsafe { GetFinalPathNameByHandleW(handle.raw(), buf.as_mut_ptr(), 32_768, 0) };
    if len == 0 || len >= 32_768 {
        return Err(GuardianError::last_win32());
    }
    let raw_str = String::from_utf16(&buf[..len as usize])
        .map_err(|_| GuardianError::Logic("canonical-path"))?;
    if raw_str.len() >= 8 && raw_str[..8].eq_ignore_ascii_case(r"\\?\UNC\") {
        return Ok(format!(r"\\{}", &raw_str[8..]));
    }
    if let Some(stripped) = raw_str.strip_prefix(r"\\?\") {
        return Ok(stripped.to_string());
    }
    Ok(raw_str)
}

fn same_owner(a: &Owner, b: &Owner) -> Result<bool, GuardianError> {
    if a.pid != b.pid || a.user_id != b.user_id || !same_birth(&a.started_at, &b.started_at)? {
        return Ok(false);
    }
    if a.executable.to_lowercase() == b.executable.to_lowercase() {
        return Ok(true);
    }
    let ca = canonical_path(&a.executable)?;
    let cb = canonical_path(&b.executable)?;
    Ok(ca.to_lowercase() == cb.to_lowercase())
}

struct CapturedProcess {
    handle: OwnedHandle,
    owner: Owner,
}

impl CapturedProcess {
    fn capture(expected: &Owner) -> Result<Option<Self>, GuardianError> {
        let self_sid = current_user_sid()?;
        if expected.pid <= 0 || expected.user_id != self_sid {
            return Err(GuardianError::Logic("foreign-owner"));
        }
        let raw = unsafe {
            OpenProcess(
                SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE,
                0,
                expected.pid as u32,
            )
        };
        let Some(handle) = OwnedHandle::new(raw) else {
            let err = unsafe { GetLastError() };
            if err == ERROR_INVALID_PARAMETER || err == ERROR_NOT_FOUND {
                return Ok(None);
            }
            return Err(GuardianError::Win32 { code: err });
        };

        let wait_state = unsafe { WaitForSingleObject(handle.raw(), 0) };
        if wait_state == WAIT_OBJECT_0 {
            let mut created = FileTime::default();
            let mut exited = FileTime::default();
            let mut kernel = FileTime::default();
            let mut user = FileTime::default();
            let ok = unsafe {
                GetProcessTimes(
                    handle.raw(),
                    &mut created,
                    &mut exited,
                    &mut kernel,
                    &mut user,
                )
            };
            if ok == 0 {
                return Err(GuardianError::last_win32());
            }
            let actual_birth = filetime_to_ticks_trunc10(created).to_string();
            if !same_birth(&actual_birth, &expected.started_at)? {
                return Err(GuardianError::Logic("identity-changed"));
            }
            return Ok(Some(Self {
                handle,
                owner: expected.clone(),
            }));
        }
        if wait_state != WAIT_TIMEOUT {
            return Err(GuardianError::last_win32());
        }

        let actual = query_process_identity(handle.raw(), expected.pid as u32)?;
        if !same_owner(expected, &actual)? {
            return Err(GuardianError::Logic("identity-changed"));
        }
        Ok(Some(Self {
            handle,
            owner: actual,
        }))
    }
}

struct CapturedJob {
    handle: OwnedHandle,
}

impl CapturedJob {
    fn is_empty(&self) -> Result<bool, GuardianError> {
        let mut accounting: JobObjectBasicAccountingInformation = unsafe { zeroed() };
        let ok = unsafe {
            QueryInformationJobObject(
                self.handle.raw(),
                JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION_CLASS,
                (&mut accounting as *mut JobObjectBasicAccountingInformation) as *mut c_void,
                size_of::<JobObjectBasicAccountingInformation>() as u32,
                null_mut(),
            )
        };
        if ok == 0 {
            return Err(GuardianError::last_win32());
        }
        Ok(accounting.active_processes == 0)
    }

    fn terminate(&self) -> Result<(), GuardianError> {
        if !self.is_empty()? {
            let ok = unsafe { TerminateJobObject(self.handle.raw(), EXIT_FAILURE_CODE as u32) };
            if ok == 0 {
                let err = GuardianError::last_win32();
                if !self.is_empty().unwrap_or(false) {
                    return Err(err);
                }
            }
        }
        Ok(())
    }
}

struct AttributeListGuard {
    _storage: Vec<usize>,
    ptr: *mut c_void,
    initialized: bool,
}

impl AttributeListGuard {
    fn new_with_job(job_slot: *mut Handle) -> Result<Self, GuardianError> {
        let mut size: usize = 0;
        unsafe {
            InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut size);
        }
        if size == 0 {
            return Err(GuardianError::last_win32());
        }
        let words = size.div_ceil(size_of::<usize>());
        let mut storage = vec![0usize; words];
        let ptr = storage.as_mut_ptr() as *mut c_void;
        let ok = unsafe { InitializeProcThreadAttributeList(ptr, 1, 0, &mut size) };
        if ok == 0 {
            return Err(GuardianError::last_win32());
        }
        let guard = Self {
            _storage: storage,
            ptr,
            initialized: true,
        };
        let ok = unsafe {
            UpdateProcThreadAttribute(
                guard.ptr,
                0,
                PROC_THREAD_ATTRIBUTE_JOB_LIST,
                job_slot as *mut c_void,
                size_of::<Handle>(),
                null_mut(),
                null_mut(),
            )
        };
        if ok == 0 {
            return Err(GuardianError::last_win32());
        }
        Ok(guard)
    }
}

impl Drop for AttributeListGuard {
    fn drop(&mut self) {
        if self.initialized && !self.ptr.is_null() {
            unsafe {
                DeleteProcThreadAttributeList(self.ptr);
            }
            self.initialized = false;
        }
    }
}

fn quote_win32_arg(value: &str) -> Result<String, GuardianError> {
    if value.contains('\0') {
        return Err(GuardianError::Logic("argument"));
    }
    let mut out = String::with_capacity(value.len() + 2);
    out.push('"');
    let mut slashes: usize = 0;
    for ch in value.chars() {
        if ch == '\\' {
            slashes += 1;
            continue;
        }
        if ch == '"' {
            for _ in 0..(slashes * 2 + 1) {
                out.push('\\');
            }
            out.push('"');
        } else {
            for _ in 0..slashes {
                out.push('\\');
            }
            out.push(ch);
        }
        slashes = 0;
    }
    for _ in 0..(slashes * 2) {
        out.push('\\');
    }
    out.push('"');
    Ok(out)
}

struct Guardian {
    job: CapturedJob,
    root: CapturedProcess,
    thread: Option<OwnedHandle>,
}

impl Guardian {
    fn create(
        job_name: &str,
        executable: &str,
        child_args: &[String],
        allow_breakaway: bool,
    ) -> Result<Self, GuardianError> {
        let wide_job = to_wide_str(job_name)?;
        let raw_job = unsafe { CreateJobObjectW(null(), wide_job.as_ptr()) };
        let last_err = unsafe { GetLastError() };
        let Some(job_handle) = OwnedHandle::new(raw_job) else {
            return Err(GuardianError::Win32 { code: last_err });
        };
        if last_err == ERROR_ALREADY_EXISTS {
            return Err(GuardianError::Logic("job-exists"));
        }

        let job = CapturedJob { handle: job_handle };

        let mut limits: JobObjectExtendedLimitInformation = unsafe { zeroed() };
        limits.basic_limit_information.limit_flags = if allow_breakaway {
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK
        } else {
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        };
        let ok = unsafe {
            SetInformationJobObject(
                job.handle.raw(),
                JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                (&limits as *const JobObjectExtendedLimitInformation) as *const c_void,
                size_of::<JobObjectExtendedLimitInformation>() as u32,
            )
        };
        if ok == 0 {
            return Err(GuardianError::last_win32());
        }

        let mut cmd = quote_win32_arg(executable)?;
        for arg in child_args {
            cmd.push(' ');
            cmd.push_str(&quote_win32_arg(arg)?);
        }
        let mut cmd_wide = to_wide_str(&cmd)?;
        if cmd_wide.len() - 1 >= 32_767 {
            return Err(GuardianError::Logic("arguments"));
        }
        let exe_wide = to_wide_str(executable)?;
        let dir_wide = Path::new(executable)
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .map(|p| to_wide_os(p.as_os_str()))
            .transpose()?;

        let mut job_slot: Handle = job.handle.raw();
        let attr_list = AttributeListGuard::new_with_job(&mut job_slot)?;

        let mut si: StartupInfoExW = unsafe { zeroed() };
        si.startup_info.cb = size_of::<StartupInfoExW>() as u32;
        // GUI controls its own first show; daemon/helpers stay console-less and hidden.
        si.startup_info.dw_flags = if allow_breakaway {
            0
        } else {
            STARTF_USESHOWWINDOW
        };
        si.lp_attribute_list = attr_list.ptr;

        let base_flags = if allow_breakaway {
            CREATE_NEW_PROCESS_GROUP
        } else {
            CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
        };
        let flags = base_flags | EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED;

        let mut pi: ProcessInformation = unsafe { zeroed() };
        let created = unsafe {
            CreateProcessW(
                exe_wide.as_ptr(),
                cmd_wide.as_mut_ptr(),
                null(),
                null(),
                0,
                flags,
                null(), // Inherit guardian environment block (e.g. ELECTRON_RUN_AS_NODE=1).
                dir_wide.as_ref().map_or(null(), |w| w.as_ptr()),
                &mut si,
                &mut pi,
            )
        };
        drop(attr_list);
        if created == 0 {
            return Err(GuardianError::last_win32());
        }

        let proc_handle =
            OwnedHandle::new(pi.h_process).ok_or(GuardianError::Logic("process-handle"))?;
        let thread_handle =
            OwnedHandle::new(pi.h_thread).ok_or(GuardianError::Logic("thread-handle"))?;

        let root_owner = match query_process_identity(proc_handle.raw(), pi.dw_process_id) {
            Ok(owner) => owner,
            Err(err) => {
                let _ = job.terminate();
                return Err(err);
            }
        };

        Ok(Self {
            job,
            root: CapturedProcess {
                handle: proc_handle,
                owner: root_owner,
            },
            thread: Some(thread_handle),
        })
    }

    fn resume(&mut self) -> Result<(), GuardianError> {
        let Some(thread) = self.thread.take() else {
            return Err(GuardianError::Logic("resume"));
        };
        let prev = unsafe { ResumeThread(thread.raw()) };
        if prev == u32::MAX {
            return Err(GuardianError::last_win32());
        }
        Ok(())
    }
}

impl Drop for Guardian {
    fn drop(&mut self) {
        let _ = self.job.terminate();
        self.thread.take();
    }
}

fn read_record(path: &Path) -> Result<Value, GuardianError> {
    let wide = to_wide_os(path.as_os_str())?;
    let attrs = unsafe { GetFileAttributesW(wide.as_ptr()) };
    if attrs == INVALID_FILE_ATTRIBUTES
        || (attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0
        || (attrs & FILE_ATTRIBUTE_DIRECTORY) != 0
    {
        return Err(GuardianError::Logic("invalid-record"));
    }
    let meta = fs::symlink_metadata(path).map_err(|_| GuardianError::Logic("invalid-record"))?;
    if !meta.is_file() || meta.len() > MAX_RECORD_BYTES {
        return Err(GuardianError::Logic("invalid-record"));
    }
    let bytes = fs::read(path).map_err(|_| GuardianError::Logic("invalid-record"))?;
    if bytes.len() as u64 > MAX_RECORD_BYTES {
        return Err(GuardianError::Logic("invalid-record"));
    }
    let text = std::str::from_utf8(&bytes).map_err(|_| GuardianError::Logic("invalid-record"))?;
    let clean = text.strip_prefix('\u{feff}').unwrap_or(text);
    let parsed: Value =
        serde_json::from_str(clean).map_err(|_| GuardianError::Logic("invalid-record"))?;
    if !parsed.is_object() {
        return Err(GuardianError::Logic("invalid-record"));
    }
    Ok(parsed)
}

fn save_record<T: Serialize>(path: &Path, value: &T) -> Result<(), GuardianError> {
    let bytes = serde_json::to_vec(value).map_err(|_| GuardianError::Logic("serialize"))?;
    let pid = unsafe { GetCurrentProcessId() };
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let mut temp_os = OsString::from(path.as_os_str());
    temp_os.push(format!(".{pid}-{seq}-{nanos:x}.tmp"));
    let temp_path = PathBuf::from(temp_os);

    {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)
            .map_err(|_| GuardianError::Logic("record-create"))?;
        if file.write_all(&bytes).is_err() || file.sync_all().is_err() {
            drop(file);
            let _ = fs::remove_file(&temp_path);
            return Err(GuardianError::Logic("record-write"));
        }
    }

    let src_wide = to_wide_os(temp_path.as_os_str())?;
    let dst_wide = to_wide_os(path.as_os_str())?;
    let moved = unsafe { MoveFileExW(src_wide.as_ptr(), dst_wide.as_ptr(), 0) };
    if moved == 0 {
        let err = GuardianError::last_win32();
        let _ = fs::remove_file(&temp_path);
        return Err(err);
    }
    Ok(())
}

fn parse_owner_value(raw: Option<&Value>) -> Result<Owner, GuardianError> {
    let obj = raw
        .and_then(Value::as_object)
        .ok_or(GuardianError::Logic("launch-scope"))?;
    let pid_i64 = obj
        .get("pid")
        .and_then(Value::as_i64)
        .ok_or(GuardianError::Logic("launch-scope"))?;
    let pid = i32::try_from(pid_i64).map_err(|_| GuardianError::Logic("launch-scope"))?;
    let started_at = obj
        .get("startedAt")
        .and_then(Value::as_str)
        .ok_or(GuardianError::Logic("launch-scope"))?
        .to_string();
    let user_id = obj
        .get("userId")
        .and_then(Value::as_str)
        .ok_or(GuardianError::Logic("launch-scope"))?
        .to_string();
    let executable = obj
        .get("executable")
        .and_then(Value::as_str)
        .ok_or(GuardianError::Logic("launch-scope"))?
        .to_string();
    Ok(Owner {
        pid,
        started_at,
        user_id,
        executable,
    })
}

fn run(mode: &str, spec_path: &Path) -> Result<(), GuardianError> {
    let spec = read_record(spec_path)?;
    let obj = spec
        .as_object()
        .ok_or(GuardianError::Logic("invalid-record"))?;

    let version = obj
        .get("version")
        .and_then(Value::as_i64)
        .ok_or(GuardianError::Logic("launch-scope"))?;
    let raw_nonce = obj
        .get("nonce")
        .and_then(Value::as_str)
        .ok_or(GuardianError::Logic("launch-scope"))?;
    let nonce = parse_uuid(raw_nonce)?;
    let job_name = obj
        .get("jobName")
        .and_then(Value::as_str)
        .ok_or(GuardianError::Logic("launch-scope"))?;
    let prefix = if mode == "gui-guardian" {
        r"Global\CruxGui-"
    } else {
        r"Global\CruxDaemon-"
    };
    if version != 1 || job_name != format!("{prefix}{nonce}") {
        return Err(GuardianError::Logic("launch-scope"));
    }

    let identity = obj
        .get("identity")
        .filter(|v| v.is_object())
        .ok_or(GuardianError::Logic("launch-scope"))?;

    let mut gui_controller: Option<CapturedProcess> = None;
    if mode == "gui-guardian" {
        let expected_controller = parse_owner_value(obj.get("controller"))?;
        let captured = CapturedProcess::capture(&expected_controller)?
            .ok_or(GuardianError::Logic("launch-scope"))?;
        let identity_user = identity
            .get("userId")
            .and_then(Value::as_str)
            .ok_or(GuardianError::Logic("launch-scope"))?;
        if captured.owner.user_id != identity_user {
            return Err(GuardianError::Logic("launch-scope"));
        }
        gui_controller = Some(captured);
    }

    let executable = obj
        .get("executable")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or(GuardianError::Logic("launch-scope"))?;

    let child_args: Vec<String> = match obj.get("args") {
        Some(Value::Array(items)) => {
            let mut out = Vec::with_capacity(items.len());
            for item in items {
                let s = item
                    .as_str()
                    .ok_or(GuardianError::Logic("launch-scope"))?;
                out.push(s.to_string());
            }
            out
        }
        _ => return Err(GuardianError::Logic("launch-scope")),
    };

    let watch_controller = match obj.get("watchController") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        _ => return Err(GuardianError::Logic("launch-scope")),
    };
    if watch_controller && gui_controller.is_none() {
        return Err(GuardianError::Logic("launch-scope"));
    }

    let mut guardian = Guardian::create(job_name, executable, &child_args, mode == "gui-guardian")?;
    let self_owner =
        query_process_identity(unsafe { GetCurrentProcess() }, unsafe { GetCurrentProcessId() })?;

    let dir = match spec_path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    };

    let proof = ProofRecord {
        version: 1,
        nonce: &nonce,
        job_name,
        identity,
        root: &guardian.root.owner,
        guardian: &self_owner,
        controller: gui_controller.as_ref().map(|c| &c.owner),
    };
    save_record(&dir.join("proof.json"), &proof)?;
    guardian.resume()?;

    // Kernel-blocked wait: 0% idle CPU, zero 15ms polling!
    let wait_result = if watch_controller {
        let controller_handle = gui_controller.as_ref().unwrap().handle.raw();
        let handles = [guardian.root.handle.raw(), controller_handle];
        unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, INFINITE) }
    } else {
        let handles = [guardian.root.handle.raw()];
        unsafe { WaitForMultipleObjects(1, handles.as_ptr(), 0, INFINITE) }
    };
    let expected_max = if watch_controller {
        WAIT_OBJECT_0 + 1
    } else {
        WAIT_OBJECT_0
    };
    if wait_result > expected_max {
        return Err(GuardianError::last_win32());
    }

    guardian.job.terminate()?;
    let deadline = Instant::now() + Duration::from_secs(10);
    while !guardian.job.is_empty()? && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(10));
    }

    let cleaned = guardian.job.is_empty()?;
    let exit_record = ExitRecord {
        version: 1,
        nonce: &nonce,
        root: &guardian.root.owner,
        cleaned,
    };
    save_record(&dir.join("exit.json"), &exit_record)?;
    Ok(())
}

fn write_failure(spec_path: &Path, err: &GuardianError) {
    let dir = match spec_path.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    };
    let (reason, native_error) = match err {
        GuardianError::Win32 { code } => {
            let reason = if *code == ERROR_ACCESS_DENIED {
                "access-denied"
            } else {
                "native-failure"
            };
            (reason, Some(*code))
        }
        GuardianError::Logic(tag) => {
            let reason = match *tag {
                "identity-changed" | "foreign-owner" => "identity-changed",
                _ => "native-failure",
            };
            (reason, None)
        }
    };
    let record = FailureRecord {
        version: 1,
        code: "native-launch-failed",
        diagnostic: FailureDiagnostic {
            code: "native-exit-unconfirmed",
            phase: "capture",
            reason,
            native_error,
        },
    };
    let _ = save_record(&dir.join("failure.json"), &record);
}

fn main() {
    let args: Vec<OsString> = std::env::args_os().skip(1).collect();
    if args.len() != 2 {
        std::process::exit(EXIT_FAILURE_CODE);
    }
    let Some(mode) = args[0].to_str() else {
        std::process::exit(EXIT_FAILURE_CODE);
    };
    if mode != "guardian" && mode != "gui-guardian" {
        std::process::exit(EXIT_FAILURE_CODE);
    }
    let spec_path = PathBuf::from(&args[1]);
    if let Err(err) = run(mode, &spec_path) {
        write_failure(&spec_path, &err);
        std::process::exit(EXIT_FAILURE_CODE);
    }
}
