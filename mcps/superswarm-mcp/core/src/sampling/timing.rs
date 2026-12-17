use axum::{body::Body, response::Response};
use http_body_util::BodyExt;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, OnceLock},
    time::Instant,
};

#[derive(Default)]
pub(crate) struct Clock {
    origin: OnceLock<Instant>,
    sent: Mutex<HashMap<String, (u64, u64)>>,
}

impl Clock {
    fn millis(&self) -> u64 {
        self.origin.get_or_init(Instant::now).elapsed().as_millis() as u64
    }
}

#[derive(Clone)]
pub(crate) struct Exchange {
    clock: Arc<Clock>,
    first: Arc<OnceLock<u64>>,
    done: u64,
    mark: Arc<OnceLock<(String, u64)>>,
}

impl Exchange {
    pub(crate) fn start(clock: &Arc<Clock>, body: Body) -> (Self, Body) {
        let trace = Self {
            clock: clock.clone(),
            first: Arc::default(),
            done: 0,
            mark: Arc::default(),
        };
        let first = trace.first.clone();
        let timer = clock.clone();
        let input = body.map_frame(move |frame| {
            if frame.data_ref().is_some_and(|value| !value.is_empty()) {
                first.get_or_init(|| timer.millis());
            }
            frame
        });
        (trace, Body::new(input))
    }

    pub(crate) fn received(mut self) -> Self {
        self.done = self.clock.millis();
        self
    }

    pub(crate) fn measure(&self, task: &mut Value, continuing: bool) -> Option<u64> {
        let id = task["id"].as_str()?.to_owned();
        let revision = task["revision"].as_u64()?;
        let previous = self.clock.sent.lock().ok()?.get(&id).copied();
        let sent = previous
            .filter(|(last, _)| last.checked_add(1) == Some(revision))
            .map(|(_, time)| time);
        let first = *self.first.get()?;
        let times = task["application_timing"].as_array_mut()?;
        if let Some(last) = times.last_mut() {
            last["resp_write_done_mono_ms"] = json!(sent);
        }
        if times.len() < 6 {
            times.push(json!({
                "req_first_byte_mono_ms":first, "req_body_done_mono_ms":self.done,
                "resp_write_done_mono_ms":null
            }));
        }
        if continuing {
            let _ = self.mark.set((id, revision));
        }
        self.done.checked_sub(sent.filter(|time| *time <= first)?)
    }

    pub(crate) fn accepts(&self, reply: Option<&Value>) -> bool {
        self.mark.get().is_some()
            && reply.is_some_and(|value| {
                value["result"]["isError"] == false && value.get("error").is_none()
            })
    }

    pub(crate) fn observe_response(self, response: Response) -> Response {
        let Some((id, revision)) = self.mark.get().cloned() else {
            return response;
        };
        if !response.status().is_success() {
            return response;
        }
        let (parts, body) = response.into_parts();
        let Some(mut remaining) = axum::body::HttpBody::size_hint(&body).exact() else {
            return Response::from_parts(parts, body);
        };
        let stream = body.map_frame(move |frame| {
            if let Some(bytes) = frame.data_ref() {
                remaining = remaining.saturating_sub(bytes.len() as u64);
                if remaining == 0
                    && let Ok(mut sent) = self.clock.sent.lock()
                {
                    let now = self.clock.millis();
                    sent.retain(|_, (_, end)| now.saturating_sub(*end) <= 3_600_000);
                    if sent.len() < 128 || sent.contains_key(&id) {
                        let entry = sent.entry(id.clone()).or_insert((revision, now));
                        if entry.0 < revision {
                            *entry = (revision, now);
                        }
                    }
                }
            }
            frame
        });
        Response::from_parts(parts, Body::new(stream))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::{Bytes, HttpBody, to_bytes};
    use hyper::body::{Frame, SizeHint};
    use std::{
        convert::Infallible,
        pin::Pin,
        task::{Context, Poll},
    };

    struct Frames(u8);

    impl HttpBody for Frames {
        type Data = Bytes;
        type Error = Infallible;

        fn poll_frame(
            mut self: Pin<&mut Self>,
            _: &mut Context<'_>,
        ) -> Poll<Option<Result<Frame<Bytes>, Infallible>>> {
            if self.0 == 0 {
                return Poll::Ready(None);
            }
            self.0 -= 1;
            Poll::Ready(Some(Ok(Frame::data(Bytes::from_static(b"x")))))
        }

        fn size_hint(&self) -> SizeHint {
            SizeHint::with_exact(u64::from(self.0))
        }
    }

    #[tokio::test]
    async fn failed_reply_and_partial_body_do_not_consume_the_clock_revision() -> anyhow::Result<()>
    {
        let clock = Arc::new(Clock::default());
        let (trace, body) = Exchange::start(&clock, Body::from("ready"));
        to_bytes(body, 32).await?;
        let trace = trace.received();
        let mut task = json!({"id":"sample","revision":3,"application_timing":[]});
        assert_eq!(trace.measure(&mut task, true), None);
        assert!(!trace.accepts(Some(&json!({"result":{"isError":true}}))));
        assert!(!trace.accepts(Some(&json!({"error":{"code":-32603}}))));
        assert!(trace.accepts(Some(&json!({"result":{"isError":false}}))));
        for complete in [false, true] {
            let mut body = trace
                .clone()
                .observe_response(Response::new(Body::new(Frames(2))))
                .into_body();
            assert!(body.frame().await.transpose()?.is_some());
            assert!(clock.sent.lock().unwrap().is_empty());
            if complete {
                assert!(body.frame().await.transpose()?.is_some());
                assert_eq!(clock.sent.lock().unwrap()["sample"].0, 3);
            }
        }
        let (restarted, body) = Exchange::start(&Arc::new(Clock::default()), Body::from("next"));
        to_bytes(body, 32).await?;
        task["revision"] = json!(4);
        assert_eq!(restarted.received().measure(&mut task, true), None);
        assert!(task["application_timing"][0]["resp_write_done_mono_ms"].is_null());
        Ok(())
    }
}
