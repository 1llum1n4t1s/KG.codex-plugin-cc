export class JsonlFramer {
  constructor(onLine) {
    this.onLine = onLine;
    this.fragments = [];
  }

  push(chunk) {
    let start = 0;
    let end = chunk.indexOf("\n");
    while (end !== -1) {
      const line = this.fragments.join("") + chunk.slice(start, end);
      this.fragments = [];
      this.onLine(line);
      start = end + 1;
      end = chunk.indexOf("\n", start);
    }
    if (start < chunk.length) {
      this.fragments.push(chunk.slice(start));
    }
  }
}
