import * as vscode from 'vscode';

/**
 * Dedicated VS Code Output Channel for Agent Fleet runtime diagnostics and debugging.
 * Users can open it via Command Palette ("Agent Fleet: Show Debug Output Log") or the sidebar button.
 */
export class FleetOutputLogger implements vscode.Disposable {
  private readonly channel: vscode.OutputChannel;

  constructor(name = 'Agent Fleet') {
    this.channel = vscode.window.createOutputChannel(name);
  }

  private format(level: string, source: string, message: string): string {
    const ts = new Date().toISOString().slice(11, 23);
    return `[${ts}] [${level}] [${source}] ${message}`;
  }

  info(source: string, message: string): void {
    this.channel.appendLine(this.format('INFO', source, message));
  }

  warn(source: string, message: string): void {
    this.channel.appendLine(this.format('WARN', source, message));
  }

  error(source: string, message: string, err?: unknown): void {
    this.channel.appendLine(this.format('ERROR', source, message));
    if (err instanceof Error && err.stack) {
      this.channel.appendLine(err.stack);
    }
  }

  show(preserveFocus = true): void {
    this.channel.show(preserveFocus);
  }

  dispose(): void {
    this.channel.dispose();
  }
}
