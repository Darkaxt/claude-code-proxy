use crate::provider::RequestContext;

/// Logs a bounded connection-recovery step (reconnect, restored, failed).
pub(super) fn notify(ctx: &RequestContext, state: &str, attempt: u32, message: &str) {
    let record = serde_json::json!({"reqId":ctx.req_id,"state":state,"attempt":attempt,"maxAttempts":3,"message":message,"time":std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d|d.as_secs()).unwrap_or(0)});
    crate::logging::create_logger("codex").warn("connection_recovery", record.as_object().cloned());
}
