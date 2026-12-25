//! Reads what the server says once it's ready: one message per line.

use std::{
    collections::HashSet,
    io::{self, BufRead, Read as _},
};

use factory_desktop_protocol::{ItemKind, MAX_LINE_BYTES, Outcome, PipeMessage, Read, read};

/// Why the last line can't be read if the server ended in the middle of it.
pub(crate) const CUT_OFF: &str = "cut off";

/// Says what a message is about, in types and counts. It's the only text about a message that may go
/// in a log, because titles, labels and addresses are the owner's work. `{:?}` leaves them out too, in
/// case someone logs a message with that.
pub fn describe(message: &PipeMessage) -> String {
    match message {
        PipeMessage::Status(status) => format!(
            "status: {} waiting, {} in progress, {} local sessions",
            status.waiting_total, status.in_progress, status.local_sessions
        ),
        PipeMessage::Ended(ended) => {
            let kind = match ended.kind {
                ItemKind::Run => "run",
                ItemKind::Job => "job",
                ItemKind::Discussion => "discussion",
                ItemKind::Other => "something",
            };
            let outcome = match ended.outcome {
                Outcome::Failed => "failed",
                Outcome::Finished => "finished",
            };
            format!("ended: {kind} {outcome}")
        }
    }
}

/// Hands on every message until the pipe ends, and skips every other line.
pub(crate) fn read_messages(mut output: impl BufRead, mut on_message: impl FnMut(PipeMessage)) {
    let mut skipped = Skipped::default();
    // A pipe that can't be read any more has ended too.
    while let Ok(Some(line)) = read_line(&mut output) {
        match line {
            Read::Message(message) => on_message(message),
            Read::Unknown(name) => skipped.unknown_type(&name),
            Read::Refused(reason) => skipped.line(reason),
        }
    }
}

/// Reads one line, and keeps no more of it than the contract allows. None: the pipe has ended.
pub(crate) fn read_line(mut output: impl BufRead) -> io::Result<Option<Read<PipeMessage>>> {
    let mut line = Vec::new();
    output
        .by_ref()
        .take(MAX_LINE_BYTES as u64)
        .read_until(b'\n', &mut line)?;
    if line.is_empty() {
        return Ok(None);
    }
    let has_line_break = line.ends_with(b"\n");
    if !has_line_break && line.len() == MAX_LINE_BYTES {
        output.skip_until(b'\n')?;
        return Ok(Some(Read::Refused("too long")));
    }
    Ok(Some(match read(&line) {
        // The last line may lack its line break. If it isn't a message either, there was more to come.
        Read::Refused(_) if !has_line_break => Read::Refused(CUT_OFF),
        line => line,
    }))
}

/// Counts something that a broken server can repeat forever, so that it doesn't fill the log.
#[derive(Default)]
pub struct LogLimit(u64);

impl LogLimit {
    /// Counts one more, and returns the count if this one goes in the log. The first ten do, and after
    /// them only the 100th, the 1,000th and so on.
    pub fn count(&mut self) -> Option<u64> {
        self.0 += 1;
        let is_due = self.0 <= 10 || self.0 == 10_u64.pow(self.0.ilog10());
        is_due.then_some(self.0)
    }
}

/// What the app skipped since the server started. Something's wrong with the server then, and that may
/// go on forever, so the log gets only part of it.
#[derive(Default)]
struct Skipped {
    lines: LogLimit,
    types: HashSet<String>,
}

impl Skipped {
    fn line(&mut self, reason: &str) {
        if let Some(count) = self.lines.count() {
            log::warn!("The app skipped a line from the server: {reason} ({count} so far).");
        }
    }

    /// Logs each type once, and no more than ten. The name is the server's own text, at any length.
    fn unknown_type(&mut self, name: &str) {
        let name: String = name.escape_default().take(64).collect();
        if self.types.len() < 10 && self.types.insert(name.clone()) {
            log::warn!(
                "The app skipped a message from the server: it doesn't know the type \"{name}\"."
            );
        }
    }
}

#[cfg(test)]
pub(crate) mod tests;
