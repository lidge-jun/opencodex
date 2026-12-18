//! Test driver only. Synthetic records: ASCII field, tab, decoded line, LF.
use std::io::{self, BufRead};

fn main() -> io::Result<()> {
    for record in io::stdin().lock().lines() {
        let record = record?;
        let (field, line) = record
            .split_once('\t')
            .ok_or(io::ErrorKind::InvalidData)?;
        match ocx_protocol::sse_field_value(line, field) {
            Some(value) => println!("+{value}"),
            None => println!("-"),
        }
    }
    Ok(())
}
