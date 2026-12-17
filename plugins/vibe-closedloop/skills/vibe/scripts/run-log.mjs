/** Flush a run's log entry before publishing the record readers use to find it. */
export function writeRunLog(text, stream = process.stdout) {
  return new Promise((resolve, reject) => {
    stream.write(text, error => error ? reject(error) : resolve());
  });
}
