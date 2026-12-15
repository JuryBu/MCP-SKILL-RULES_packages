use reqwest::{Response, header};
use serde_json::Value;

const MAX_REPLY_BYTES: usize = 128 * 1024;

pub(super) async fn read_reply(mut response: Response, request_id: &str) -> Option<Value> {
    if response
        .content_length()
        .is_some_and(|length| length > MAX_REPLY_BYTES as u64)
    {
        return None;
    }
    let media = response
        .headers()
        .get(header::CONTENT_TYPE)?
        .to_str()
        .ok()?
        .split(';')
        .next()?
        .trim();
    let streaming = media.eq_ignore_ascii_case("text/event-stream");
    if !streaming && !media.eq_ignore_ascii_case("application/json") {
        return None;
    }
    let mut decoder = EventDecoder::default();
    let mut json_bytes = Vec::new();
    let mut budget = MAX_REPLY_BYTES;
    while let Some(chunk) = response.chunk().await.ok()? {
        budget = budget.checked_sub(chunk.len())?;
        if streaming {
            if let Some(packet) = decoder.push(&chunk, request_id) {
                return Some(packet);
            }
        } else {
            json_bytes.extend_from_slice(&chunk);
        }
    }
    if streaming {
        return None;
    }
    match serde_json::from_slice(&json_bytes).ok()? {
        Value::Array(packets) => {
            let mut matches = packets
                .into_iter()
                .filter(|packet| packet["id"].as_str() == Some(request_id));
            let packet = matches.next()?;
            matches.next().is_none().then_some(packet)
        }
        packet => Some(packet),
    }
}

#[derive(Default)]
struct EventDecoder {
    line: Vec<u8>,
    data: Vec<u8>,
    skip_lf: bool,
    started: bool,
    custom: bool,
}

impl EventDecoder {
    fn push(&mut self, chunk: &[u8], request_id: &str) -> Option<Value> {
        for &byte in chunk {
            if std::mem::take(&mut self.skip_lf) && byte == b'\n' {
                continue;
            }
            if !matches!(byte, b'\r' | b'\n') {
                self.line.push(byte);
                continue;
            }
            self.skip_lf = byte == b'\r';
            let packet = self.end_line(request_id);
            self.line.clear();
            if packet.is_some() {
                return packet;
            }
        }
        None
    }

    fn end_line(&mut self, request_id: &str) -> Option<Value> {
        let line = if std::mem::replace(&mut self.started, true) {
            self.line.as_slice()
        } else {
            self.line
                .strip_prefix(&[0xef, 0xbb, 0xbf])
                .unwrap_or(&self.line)
        };
        if line.is_empty() {
            let packet = if self.custom || self.data.is_empty() {
                None
            } else {
                serde_json::from_slice::<Value>(&self.data)
                    .ok()
                    .filter(|message| message["id"].as_str() == Some(request_id))
            };
            self.custom = false;
            self.data.clear();
            return packet;
        }
        let mut fields = line.splitn(2, |byte| *byte == b':');
        let name = fields.next()?;
        let value = fields.next().unwrap_or_default();
        let value = value.strip_prefix(b" ").unwrap_or(value);
        match name {
            b"event" => self.custom = !value.is_empty() && value != b"message",
            b"data" => {
                self.data.extend_from_slice(value);
                self.data.push(b'\n');
            }
            _ => {}
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn split_frames_preserve_only_the_requested_message() {
        let input = concat!(
            "\u{feff}: keep-alive\r\n\r\n",
            "event: unrelated\ndata: {\"id\":\"selected\",\"result\":false}\n\n",
            "data: {\"jsonrpc\":\"2.0\",\"id\":\"other\",\"result\":{}}\r\r",
            "event: message\r\nid: 1\r\ndata: {\"jsonrpc\":\"2.0\",\r\n",
            "data:\"id\":\"selected\",\"result\":{\"text\":\"已入队\"}}\r\n\r\n"
        );
        let mut decoder = EventDecoder::default();
        let packet = input
            .as_bytes()
            .chunks(1)
            .find_map(|chunk| decoder.push(chunk, "selected"));
        assert_eq!(
            packet,
            Some(json!({"jsonrpc":"2.0","id":"selected","result":{"text":"已入队"}}))
        );
    }

    #[test]
    fn no_eof_flush_and_no_fabricated_receipt_from_an_unrelated_id() {
        let mut decoder = EventDecoder::default();
        let incomplete = b"data: not-json\n\ndata: {\"id\":null}\n\ndata: {\"id\":\"other\"}\n\ndata: {\"id\":\"selected\",\"result\":{}}\n";
        assert!(decoder.push(incomplete, "selected").is_none());
        assert!(decoder.push(b"\n", "selected").is_some());
    }
}
