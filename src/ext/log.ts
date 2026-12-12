import * as vscode from 'vscode';

let channel: vscode.LogOutputChannel | undefined;

export function initLog(context: vscode.ExtensionContext): vscode.LogOutputChannel {
  channel = vscode.window.createOutputChannel('Claude Accounts', { log: true });
  context.subscriptions.push(channel);
  return channel;
}

/** Never log secrets: callers pass messages, not token blobs. */
export const log = {
  info: (msg: string) => channel?.info(msg),
  warn: (msg: string) => channel?.warn(msg),
  error: (msg: string, err?: unknown) => channel?.error(err ? `${msg}: ${errMsg(err)}` : msg),
  debug: (msg: string) => channel?.debug(msg),
  show: () => channel?.show(true),
};

export function errMsg(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
