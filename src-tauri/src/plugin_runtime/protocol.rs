use super::PluginFailure;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use std::io::{self, Read, Write};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub(super) const UI_LIMIT: usize = 64 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct StandardInvocation {
    pub page: String,
    pub entry: Option<String>,
    pub source: Option<String>,
    pub message: Value,
}
pub(super) const API_VERSION: u32 = 1;
pub(super) const FRAME_LIMIT: usize = 8 * 1024 * 1024;
pub(super) const SOURCE_LIMIT: usize =
    crate::infrastructure::plugins::limits_generated::ENTRY_SOURCE_BYTES;
const _: () = assert!(SOURCE_LIMIT < FRAME_LIMIT);

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum HostFrame {
    Start {
        protocol: u32,
        source: String,
        activation: Value,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        preparing: bool,
    },
    Invoke {
        id: u64,
        method: String,
        args: Value,
    },
    Complete {
        id: u64,
        outcome: Result<Value, PluginFailure>,
    },
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum WorkerFrame {
    Ready {
        protocol: u32,
        outcome: Result<Value, PluginFailure>,
    },
    Return {
        id: u64,
        outcome: Result<Value, PluginFailure>,
    },
    Call {
        id: u64,
        method: String,
        args: Vec<Value>,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        programmatic: bool,
    },
    Cancel {
        id: u64,
    },
}

fn frame_length(header: [u8; 4]) -> io::Result<usize> {
    let length = u32::from_be_bytes(header) as usize;
    if (1..=FRAME_LIMIT).contains(&length) {
        Ok(length)
    } else {
        Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid frame length",
        ))
    }
}

fn payload(value: &impl Serialize) -> io::Result<Vec<u8>> {
    let bytes = serde_json::to_vec(value).map_err(io::Error::other)?;
    if bytes.len() > FRAME_LIMIT {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "frame too large",
        ));
    }
    Ok(bytes)
}

pub(super) fn read<R: Read, T: DeserializeOwned>(input: &mut R) -> io::Result<Option<T>> {
    let mut header = [0; 4];
    if input.read(&mut header[..1])? == 0 {
        return Ok(None);
    }
    input.read_exact(&mut header[1..])?;
    let mut data = vec![0; frame_length(header)?];
    input.read_exact(&mut data)?;
    serde_json::from_slice(&data)
        .map(Some)
        .map_err(io::Error::other)
}

pub(super) fn write<W: Write>(output: &mut W, value: &impl Serialize) -> io::Result<()> {
    let data = payload(value)?;
    output.write_all(&(data.len() as u32).to_be_bytes())?;
    output.write_all(&data)?;
    output.flush()
}

pub(super) async fn read_async<R: AsyncRead + Unpin, T: DeserializeOwned>(
    input: &mut R,
) -> io::Result<Option<T>> {
    let mut header = [0; 4];
    if input.read(&mut header[..1]).await? == 0 {
        return Ok(None);
    }
    input.read_exact(&mut header[1..]).await?;
    let mut data = vec![0; frame_length(header)?];
    input.read_exact(&mut data).await?;
    serde_json::from_slice(&data)
        .map(Some)
        .map_err(io::Error::other)
}

pub(super) async fn write_async<W: AsyncWrite + Unpin>(
    output: &mut W,
    value: &impl Serialize,
) -> io::Result<()> {
    let data = payload(value)?;
    output.write_all(&(data.len() as u32).to_be_bytes()).await?;
    output.write_all(&data).await?;
    output.flush().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn framing_round_trips_calls_and_rejects_excess_length_before_reading_payload() {
        let mut bytes = Vec::new();
        let frame = WorkerFrame::Call {
            id: 4,
            method: "chapters.readCurrent".into(),
            args: vec![],
            programmatic: false,
        };
        write(&mut bytes, &frame).unwrap();
        let mut stream = bytes.as_slice();
        assert!(matches!(
            read(&mut stream).unwrap(),
            Some(WorkerFrame::Call { id: 4, .. })
        ));
        assert!(read::<_, WorkerFrame>(&mut stream).unwrap().is_none());
        let mut excess = ((FRAME_LIMIT + 1) as u32)
            .to_be_bytes()
            .as_slice()
            .to_owned();
        excess.extend_from_slice(b"never read");
        let mut stream = excess.as_slice();
        assert!(read::<_, WorkerFrame>(&mut stream).is_err());
        assert_eq!(stream, b"never read");
    }
}
