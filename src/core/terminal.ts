import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import tty from "node:tty";
import { Worker } from "node:worker_threads";

/** A stopped command, or something that a command leaves running, may keep its output open. This is how long to wait for the rest. */
const REST = 1_000;

/** Runs apart from everything else, so only this waits when the terminal takes nothing. */
const WRITER = `
  const { parentPort } = require("node:worker_threads");
  const fs = require("node:fs");
  const tty = require("node:tty");
  const streams = new Map();
  const open = (fd) => {
    // Only this kind of stream shows every character correctly on Windows.
    const stream = tty.isatty(fd) ? new tty.WriteStream(fd) : { write: (text, done) => { fs.writeSync(fd, text); if (done) done(); } };
    if (stream.on) stream.on("error", () => {});
    streams.set(fd, stream);
    return stream;
  };
  parentPort.on("message", async ({ fd, text }) => {
    if (text !== undefined) {
      (streams.get(fd) ?? open(fd)).write(text);
      return;
    }
    await Promise.all([...streams.values()].map((stream) => new Promise((done) => stream.write("", done))));
    parentPort.postMessage("written");
  });
`;

/** The terminal behind a standard stream, if there is one. */
export function terminalAt(fd: 1 | 2): number | undefined {
  return tty.isatty(fd) ? fd : undefined;
}

/**
 * Shows the output of a command in the terminal without letting the terminal hold the command up. A click into a
 * Windows console, or Ctrl+S elsewhere, stops everything that writes to it. A test runner that hangs for a minute that
 * way reports failures that have nothing to do with the code.
 */
export class TerminalOutput {
  private readonly writer = new Worker(WRITER, { eval: true });
  private readonly broken = new Promise<void>((resolve) => { this.writer.once("error", () => resolve()); });
  private readonly open: Promise<void>[] = [];

  show(stream: Readable, terminal: number): void {
    // Output of the other stream must not end up inside a character.
    const decoder = new StringDecoder("utf8");
    stream.on("data", (data: Buffer) => this.writer.postMessage({ fd: terminal, text: decoder.write(data) }));
    this.open.push(new Promise((resolve) => { stream.on("close", resolve); }));
  }

  /** Call this after the command has ended. Resolves once the terminal has taken everything. */
  async finish(): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.all(this.open), new Promise((resolve) => { timer = setTimeout(resolve, REST); })]);
    clearTimeout(timer);
    const written = new Promise<void>((resolve) => { this.writer.once("message", () => resolve()); });
    this.writer.postMessage({});
    // Without a working terminal there is nobody to show anything to, and the result of the command stays the same.
    await Promise.race([written, this.broken]);
    // What a command left running can still show something, but nobody waits for it.
    this.writer.unref();
    void Promise.all(this.open).then(() => this.writer.terminate());
  }
}
