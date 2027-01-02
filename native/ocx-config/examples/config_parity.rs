#![forbid(unsafe_code)]

use std::io::{self, Read, Write};
use std::path::Path;
use std::process::ExitCode;
use std::time::Instant;

use ocx_config::{
    ConfigMutationLock, GenerationObservation, LoadSource, WriteOptions, WriteOutcome,
    diagnose_config_from_path, mutate_config_file_str, observe_generation,
};
use ocx_wire::{JsonDoc, JsonObject, JsonValue};

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() {
        eprintln!("usage: config_parity <load|mutate|try-lock|hold-lock|observe-gen> ...");
        return ExitCode::from(2);
    }

    match args[0].as_str() {
        "load" => cmd_load(&args[1..]),
        "mutate" => cmd_mutate(&args[1..]),
        "try-lock" => cmd_try_lock(&args[1..]),
        "hold-lock" => cmd_hold_lock(&args[1..]),
        "observe-gen" => cmd_observe_gen(&args[1..]),
        other => {
            eprintln!("unknown subcommand: {other}");
            ExitCode::from(2)
        }
    }
}

fn cmd_load(args: &[String]) -> ExitCode {
    if args.len() != 1 {
        eprintln!("usage: config_parity load <config_path>");
        return ExitCode::from(2);
    }
    let report = diagnose_config_from_path(Path::new(&args[0]));
    let mut out = JsonObject::new();
    let source = match report.source {
        LoadSource::Default => "default",
        LoadSource::File => "file",
        LoadSource::Fallback => "fallback",
    };
    out.set("source", JsonValue::from(source));
    out.set(
        "error",
        match report.error {
            Some(err) => JsonValue::from(err),
            None => JsonValue::Null,
        },
    );
    out.set("port", JsonValue::from(u64::from(report.view.port)));
    out.set(
        "defaultProvider",
        JsonValue::from(report.view.default_provider),
    );
    out.set(
        "warningsCount",
        JsonValue::from(report.warnings.len() as u64),
    );
    out.set(
        "salvaged",
        JsonValue::Array(report.salvaged.into_iter().map(JsonValue::from).collect()),
    );
    out.set(
        "envRefs",
        JsonValue::Array(
            report
                .view
                .env_references
                .into_iter()
                .map(|(path, val)| {
                    let mut pair = JsonObject::new();
                    pair.set("path", JsonValue::from(path));
                    pair.set("value", JsonValue::from(val));
                    JsonValue::Object(pair)
                })
                .collect(),
        ),
    );
    out.set(
        "providers",
        JsonValue::Array(
            report
                .view
                .providers
                .keys()
                .cloned()
                .map(JsonValue::from)
                .collect(),
        ),
    );
    out.set(
        "rawSha256",
        match report.raw_sha256 {
            Some(sha) => JsonValue::from(sha),
            None => JsonValue::Null,
        },
    );
    println!(
        "{}",
        JsonDoc::from_value(JsonValue::Object(out)).to_json_string()
    );
    ExitCode::SUCCESS
}

fn cmd_mutate(args: &[String]) -> ExitCode {
    if args.len() < 2 {
        eprintln!("usage: config_parity mutate <home_dir> <patch_json> [--provenance] [--create]");
        return ExitCode::from(2);
    }
    let home = Path::new(&args[0]);
    let patch_json = &args[1];
    let mut opts = WriteOptions::default();
    for flag in &args[2..] {
        match flag.as_str() {
            "--provenance" => opts.record_provenance = true,
            "--create" => opts.create_if_missing = true,
            other => {
                eprintln!("unknown flag: {other}");
                return ExitCode::from(2);
            }
        }
    }
    let start = Instant::now();
    match mutate_config_file_str(home, patch_json, opts) {
        Ok(WriteOutcome::Written {
            generation, sha256, ..
        }) => {
            println!(
                "OK\twritten\t{generation}\t{sha256}\t{}",
                start.elapsed().as_millis()
            );
            ExitCode::SUCCESS
        }
        Ok(WriteOutcome::Unchanged { generation, sha256 }) => {
            println!(
                "OK\tunchanged\t{generation}\t{sha256}\t{}",
                start.elapsed().as_millis()
            );
            ExitCode::SUCCESS
        }
        Err(err) => {
            let status = err.http_status();
            let retry_after = err
                .retry_after_secs()
                .map_or_else(|| "none".to_owned(), |s| s.to_string());
            println!(
                "ERR\t{status}\t{retry_after}\t{}\t{err}",
                start.elapsed().as_millis()
            );
            ExitCode::from(1)
        }
    }
}

fn cmd_try_lock(args: &[String]) -> ExitCode {
    if args.len() != 1 {
        eprintln!("usage: config_parity try-lock <home_dir>");
        return ExitCode::from(2);
    }
    let start = Instant::now();
    match ConfigMutationLock::acquire(Path::new(&args[0])) {
        Ok(lock) => {
            let generation = lock.read_generation().unwrap_or(0);
            let _ = lock.commit();
            println!("OK\t{generation}\t{}", start.elapsed().as_millis());
            ExitCode::SUCCESS
        }
        Err(err) => {
            let status = err.http_status();
            let retry_after = err
                .retry_after_secs()
                .map_or_else(|| "none".to_owned(), |s| s.to_string());
            println!(
                "BUSY\t{status}\t{retry_after}\t{}\t{err}",
                start.elapsed().as_millis()
            );
            ExitCode::from(1)
        }
    }
}

fn cmd_hold_lock(args: &[String]) -> ExitCode {
    if args.len() != 1 {
        eprintln!("usage: config_parity hold-lock <home_dir>");
        return ExitCode::from(2);
    }
    let lock = match ConfigMutationLock::acquire(Path::new(&args[0])) {
        Ok(lock) => lock,
        Err(err) => {
            eprintln!("ERR\t{}\t{err}", err.http_status());
            return ExitCode::from(1);
        }
    };
    let mut stdout = io::stdout();
    let _ = writeln!(stdout, "LOCKED");
    let _ = stdout.flush();
    let mut sink = Vec::new();
    let _ = io::stdin().read_to_end(&mut sink);
    let _ = lock.commit();
    ExitCode::SUCCESS
}

fn cmd_observe_gen(args: &[String]) -> ExitCode {
    if args.len() != 1 {
        eprintln!("usage: config_parity observe-gen <home_dir>");
        return ExitCode::from(2);
    }
    match observe_generation(Path::new(&args[0])) {
        GenerationObservation::Absent => println!("ABSENT"),
        GenerationObservation::Ready(val) => println!("READY\t{val}"),
        GenerationObservation::Unavailable { busy } => println!("UNAVAILABLE\t{busy}"),
    }
    ExitCode::SUCCESS
}
