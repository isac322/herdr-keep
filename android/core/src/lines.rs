use std::io;

use tokio::io::{AsyncBufRead, AsyncBufReadExt};

/// Longest JSON line accepted from a daemon; a full state snapshot is well under 1 MiB.
pub const MAX_LINE: usize = 16 * 1024 * 1024;

/// Read one line into `line`, without its newline. False at end of stream.
pub async fn read_line<R: AsyncBufRead + Unpin>(
    r: &mut R,
    line: &mut Vec<u8>,
    max: usize,
) -> io::Result<bool> {
    line.clear();
    loop {
        let chunk = r.fill_buf().await?;
        if chunk.is_empty() {
            return Ok(!line.is_empty());
        }
        let newline = chunk.iter().position(|&b| b == b'\n');
        let take = newline.unwrap_or(chunk.len());
        if line.len() + take > max {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "the daemon sent a line that is too long",
            ));
        }
        line.extend_from_slice(&chunk[..take]);
        r.consume(take + usize::from(newline.is_some()));
        if newline.is_some() {
            return Ok(true);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::BufReader;

    #[tokio::test]
    async fn splits_lines_across_buffers_and_rejects_long_ones() {
        let mut r = BufReader::with_capacity(3, &b"12345\n\nlast"[..]);
        let mut line = Vec::new();
        let mut seen = Vec::new();
        while read_line(&mut r, &mut line, 5).await.unwrap() {
            seen.push(String::from_utf8(line.clone()).unwrap());
        }
        assert_eq!(seen, ["12345", "", "last"]);

        let mut endless = BufReader::with_capacity(3, &b"123456"[..]);
        assert!(read_line(&mut endless, &mut line, 5).await.is_err());
    }
}
