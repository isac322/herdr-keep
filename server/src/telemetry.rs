use crate::protocol::SERVER_RELEASE_VERSION;
use opentelemetry::trace::{SpanId, Status, TracerProvider as _};
use opentelemetry::{Array, KeyValue, Value as OtelValue};
use opentelemetry_otlp::SpanExporter as OtlpSpanExporter;
use opentelemetry_sdk::Resource;
use opentelemetry_sdk::error::{OTelSdkError, OTelSdkResult};
use opentelemetry_sdk::trace::{
    BatchConfigBuilder, BatchSpanProcessor, SdkTracerProvider, SpanData, SpanExporter,
    span_processor_with_async_runtime::BatchSpanProcessor as AsyncBatchSpanProcessor,
};
use serde_json::{Map, Value, json};
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, UNIX_EPOCH};
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::{EnvFilter, Layer};

pub struct TelemetryGuard {
    provider: Option<SdkTracerProvider>,
}

impl TelemetryGuard {
    pub fn shutdown(&mut self) {
        let Some(provider) = self.provider.take() else {
            return;
        };
        let do_shutdown = move || {
            let _ = provider.force_flush();
            let _ = provider.shutdown();
        };
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            if handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread {
                tokio::task::block_in_place(do_shutdown);
                return;
            }
        }
        do_shutdown();
    }
}

impl Drop for TelemetryGuard {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[derive(Debug)]
struct JsonlState {
    writer: BufWriter<File>,
    shutdown: bool,
}

#[derive(Debug)]
pub struct JsonlSpanExporter {
    path: PathBuf,
    state: Mutex<JsonlState>,
}

impl JsonlSpanExporter {
    pub fn new(path: impl AsRef<Path>) -> Result<Self, String> {
        let p = path.as_ref().to_path_buf();
        if let Some(parent) = p.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(|e| {
                    format!(
                        "Failed to create OTel JSONL dir {}: {}",
                        parent.display(),
                        e
                    )
                })?;
            }
        }
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&p)
            .map_err(|e| format!("Failed to open OTel JSONL file {}: {}", p.display(), e))?;
        Ok(Self {
            path: p,
            state: Mutex::new(JsonlState {
                writer: BufWriter::with_capacity(64 * 1024, file),
                shutdown: false,
            }),
        })
    }
}

fn otel_value_to_json(val: &OtelValue) -> Value {
    match val {
        OtelValue::Bool(b) => Value::Bool(*b),
        OtelValue::I64(n) => json!(*n),
        OtelValue::F64(f) => json!(*f),
        OtelValue::String(s) => Value::String(s.as_str().to_string()),
        OtelValue::Array(arr) => match arr {
            Array::Bool(v) => Value::Array(v.iter().map(|b| Value::Bool(*b)).collect()),
            Array::I64(v) => Value::Array(v.iter().map(|n| json!(*n)).collect()),
            Array::F64(v) => Value::Array(v.iter().map(|f| json!(*f)).collect()),
            Array::String(v) => Value::Array(
                v.iter()
                    .map(|s| Value::String(s.as_str().to_string()))
                    .collect(),
            ),
            _ => Value::String(format!("{arr:?}")),
        },
        _ => Value::String(format!("{val:?}")),
    }
}

fn system_time_ns(t: std::time::SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos().min(u64::MAX as u128) as u64)
        .unwrap_or(0)
}

fn span_data_to_json(span: &SpanData) -> Value {
    let start_ns = system_time_ns(span.start_time);
    let end_ns = system_time_ns(span.end_time);
    let duration_us = end_ns.saturating_sub(start_ns) as f64 / 1000.0;
    let parent_span_id = if span.parent_span_id == SpanId::INVALID {
        Value::Null
    } else {
        Value::String(span.parent_span_id.to_string())
    };
    let (status_code, status_desc) = match &span.status {
        Status::Unset => ("unset", None),
        Status::Ok => ("ok", None),
        Status::Error { description } => ("error", Some(description.as_ref().to_string())),
    };
    let mut attrs = Map::with_capacity(span.attributes.len());
    for KeyValue { key, value, .. } in &span.attributes {
        attrs.insert(key.as_str().to_string(), otel_value_to_json(value));
    }

    let mut obj = Map::new();
    obj.insert(
        "trace_id".into(),
        Value::String(span.span_context.trace_id().to_string()),
    );
    obj.insert(
        "span_id".into(),
        Value::String(span.span_context.span_id().to_string()),
    );
    obj.insert("parent_span_id".into(), parent_span_id);
    obj.insert("name".into(), Value::String(span.name.as_ref().to_string()));
    obj.insert("start_ns".into(), json!(start_ns));
    obj.insert("end_ns".into(), json!(end_ns));
    obj.insert("duration_us".into(), json!(duration_us));
    obj.insert(
        "status".into(),
        match status_desc {
            Some(desc) => json!({ "code": status_code, "description": desc }),
            None => json!(status_code),
        },
    );
    obj.insert("attributes".into(), Value::Object(attrs));
    Value::Object(obj)
}

impl SpanExporter for JsonlSpanExporter {
    async fn export(&self, batch: Vec<SpanData>) -> OTelSdkResult {
        if batch.is_empty() {
            return Ok(());
        }
        let mut lines = String::with_capacity(batch.len() * 256);
        for span in &batch {
            let val = span_data_to_json(span);
            if let Ok(s) = serde_json::to_string(&val) {
                lines.push_str(&s);
                lines.push('\n');
            }
        }
        let mut st = self.state.lock().map_err(|e| {
            OTelSdkError::InternalFailure(format!("JsonlSpanExporter mutex poisoned: {e}"))
        })?;
        if st.shutdown {
            return Err(OTelSdkError::AlreadyShutdown);
        }
        st.writer.write_all(lines.as_bytes()).map_err(|e| {
            OTelSdkError::InternalFailure(format!(
                "Failed writing OTel JSONL {}: {e}",
                self.path.display()
            ))
        })?;
        st.writer.flush().map_err(|e| {
            OTelSdkError::InternalFailure(format!(
                "Failed flushing OTel JSONL {}: {e}",
                self.path.display()
            ))
        })?;
        Ok(())
    }

    fn force_flush(&self) -> OTelSdkResult {
        let mut st = self.state.lock().map_err(|e| {
            OTelSdkError::InternalFailure(format!("JsonlSpanExporter mutex poisoned: {e}"))
        })?;
        st.writer.flush().map_err(|e| {
            OTelSdkError::InternalFailure(format!(
                "Failed flushing OTel JSONL {}: {e}",
                self.path.display()
            ))
        })
    }

    fn shutdown_with_timeout(&self, _timeout: Duration) -> OTelSdkResult {
        let mut st = self.state.lock().map_err(|e| {
            OTelSdkError::InternalFailure(format!("JsonlSpanExporter mutex poisoned: {e}"))
        })?;
        st.shutdown = true;
        st.writer.flush().map_err(|e| {
            OTelSdkError::InternalFailure(format!("Failed flushing OTel JSONL on shutdown: {e}"))
        })
    }
}

fn non_empty_env(name: &str) -> Option<String> {
    env::var(name)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

pub fn init_telemetry() -> TelemetryGuard {
    let jsonl_path = non_empty_env("HERDR_KEEPD_OTEL_JSONL");
    let otlp_endpoint = non_empty_env("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT")
        .or_else(|| non_empty_env("OTEL_EXPORTER_OTLP_ENDPOINT"));

    let fmt_filter =
        || EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("warn"));

    if jsonl_path.is_none() && otlp_endpoint.is_none() {
        let _ = tracing_subscriber::fmt()
            .with_env_filter(fmt_filter())
            .with_writer(std::io::stderr)
            .try_init();
        return TelemetryGuard { provider: None };
    }

    let service_name =
        non_empty_env("OTEL_SERVICE_NAME").unwrap_or_else(|| "herdr-keepd".to_string());
    let resource = Resource::builder()
        .with_service_name(service_name)
        .with_attribute(KeyValue::new("service.version", SERVER_RELEASE_VERSION))
        .build();

    let batch_cfg = BatchConfigBuilder::default()
        .with_max_queue_size(65_536)
        .with_max_export_batch_size(2048)
        .with_scheduled_delay(Duration::from_millis(150))
        .build();

    let mut builder = SdkTracerProvider::builder().with_resource(resource);
    let mut attached_any = false;

    if let Some(ref p) = jsonl_path {
        match JsonlSpanExporter::new(p) {
            Ok(exporter) => {
                let bsp = BatchSpanProcessor::builder(exporter)
                    .with_batch_config(batch_cfg)
                    .build();
                builder = builder.with_span_processor(bsp);
                attached_any = true;
            }
            Err(e) => {
                eprintln!("herdr-keepd otel jsonl init error: {}", e);
            }
        }
    }

    if otlp_endpoint.is_some() {
        match OtlpSpanExporter::builder().with_http().build() {
            Ok(exporter) => {
                let otlp_cfg = BatchConfigBuilder::default()
                    .with_max_queue_size(65_536)
                    .with_max_export_batch_size(2048)
                    .with_scheduled_delay(Duration::from_millis(150))
                    .build();
                let bsp =
                    AsyncBatchSpanProcessor::builder(exporter, opentelemetry_sdk::runtime::Tokio)
                        .with_batch_config(otlp_cfg)
                        .build();
                builder = builder.with_span_processor(bsp);
                attached_any = true;
            }
            Err(e) => {
                eprintln!("herdr-keepd otlp exporter init error: {}", e);
            }
        }
    }

    if !attached_any {
        let _ = tracing_subscriber::fmt()
            .with_env_filter(fmt_filter())
            .with_writer(std::io::stderr)
            .try_init();
        return TelemetryGuard { provider: None };
    }

    let provider = builder.build();
    opentelemetry::global::set_tracer_provider(provider.clone());
    let tracer = provider.tracer("herdr-keepd");

    let otel_filter = EnvFilter::try_from_env("HERDR_KEEPD_OTEL_FILTER")
        .unwrap_or_else(|_| EnvFilter::new("herdr_keepd=debug"));

    let fmt_layer = tracing_subscriber::fmt::layer()
        .with_writer(std::io::stderr)
        .with_filter(fmt_filter());

    let otel_layer = tracing_opentelemetry::layer()
        .with_tracer(tracer)
        .with_filter(otel_filter);

    let _ = tracing_subscriber::registry()
        .with(fmt_layer)
        .with(otel_layer)
        .try_init();

    TelemetryGuard {
        provider: Some(provider),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use opentelemetry::trace::{Span as _, Tracer as _};
    use tempfile::TempDir;

    #[test]
    fn jsonl_exporter_writes_valid_span_records() {
        let dir = TempDir::new().unwrap();
        let out_path = dir.path().join("otel").join("spans.jsonl");
        let exporter = JsonlSpanExporter::new(&out_path).unwrap();

        let provider = SdkTracerProvider::builder()
            .with_simple_exporter(exporter)
            .build();
        let tracer = provider.tracer("test");
        let mut span = tracer
            .span_builder("unit.test.span")
            .with_attributes([
                KeyValue::new("rpc.method", "state.snapshot"),
                KeyValue::new("db.lock_wait_us", 42_i64),
                KeyValue::new("cache_hit", true),
            ])
            .start(&tracer);
        span.end();
        provider.force_flush().unwrap();
        provider.shutdown().unwrap();

        let raw = fs::read_to_string(&out_path).unwrap();
        let lines: Vec<&str> = raw.lines().filter(|l| !l.trim().is_empty()).collect();
        assert_eq!(lines.len(), 1);
        let parsed: Value = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(
            parsed.get("name").and_then(|v| v.as_str()),
            Some("unit.test.span")
        );
        assert!(
            parsed
                .get("trace_id")
                .and_then(|v| v.as_str())
                .map(|s| s.len() == 32)
                .unwrap_or(false)
        );
        assert!(
            parsed
                .get("span_id")
                .and_then(|v| v.as_str())
                .map(|s| s.len() == 16)
                .unwrap_or(false)
        );
        assert!(parsed.get("duration_us").and_then(|v| v.as_f64()).is_some());
        assert_eq!(
            parsed
                .pointer("/attributes/rpc.method")
                .and_then(|v| v.as_str()),
            Some("state.snapshot")
        );
        assert_eq!(
            parsed
                .pointer("/attributes/db.lock_wait_us")
                .and_then(|v| v.as_i64()),
            Some(42)
        );
        assert_eq!(
            parsed
                .pointer("/attributes/cache_hit")
                .and_then(|v| v.as_bool()),
            Some(true)
        );
    }
}
