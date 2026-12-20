import { WebTerminalMgr } from "./types";
import RecordingButton from "./RecordingButton";
import MacroRecordButton from "./MacroRecordButton";
import MacroReplayPopover from "./MacroReplayPopover";
import HostKeyPopover from "./HostKeyPopover";
import TotpPopover from "./TotpPopover";
import SessionConnectionHealthControl from "../../session/SessionConnectionHealthControl";
import { useSessionConnectionHealth } from "../../../hooks/session/useSessionConnectionHealth";
import {
  Clipboard,
  Copy,
  FileCode,
  History,
  Maximize2,
  Minimize2,
  RotateCcw,
  Send,
  Share2,
  StopCircle,
  Trash2,
  Unplug,
} from "lucide-react";

function TerminalToolbar({ mgr }: { mgr: WebTerminalMgr }) {
  const health = useSessionConnectionHealth({
    protocol: "ssh",
    status: mgr.status,
    session: mgr.session,
    backendSessionId: mgr.session.backendSessionId,
    connection: mgr.connection,
    enabled: mgr.isSsh,
  });
  return (
    <div className="flex items-center gap-2" data-testid="terminal-toolbar">
      <button
        onMouseDown={(event) => event.preventDefault()}
        onClick={mgr.copySelection}
        className="app-bar-button p-2"
        data-tooltip="Copy selection"
        aria-label="Copy selection"
      >
        <Copy size={14} />
      </button>
      {mgr.shareSelectionWithMcp && (
        <button
          onMouseDown={(event) => event.preventDefault()}
          onClick={mgr.shareSelectionWithMcp}
          className="app-bar-button p-2"
          data-tooltip="Share selection with MCP"
          aria-label="Share selection with MCP"
        >
          <Share2 size={14} />
        </button>
      )}
      <button
        onClick={mgr.pasteFromClipboard}
        className="app-bar-button p-2"
        data-tooltip="Paste"
        aria-label="Paste"
      >
        <Clipboard size={14} />
      </button>
      {mgr.isSsh && (
        <>
          <button
            onClick={() => mgr.setShowScriptSelector(true)}
            className="app-bar-button p-2"
            data-tooltip="Run Script"
            aria-label="Run Script"
          >
            <FileCode size={14} />
          </button>
          <button
            onClick={mgr.commandHistory.togglePanel}
            className={`app-bar-button p-2 ${mgr.commandHistory.isOpen ? "text-success" : ""}`}
            data-tooltip="Command History"
            aria-label="Command History"
          >
            <History size={14} />
          </button>
          <button
            onClick={mgr.sendCancel}
            className="app-bar-button p-2 hover:text-error"
            data-tooltip="Send Ctrl+C"
            aria-label="Send Ctrl+C"
          >
            <StopCircle size={14} />
          </button>
          <button
            onClick={mgr.disconnectSsh}
            className="app-bar-button p-2 hover:text-error"
            data-tooltip="Disconnect"
            aria-label="Disconnect"
            data-testid="terminal-disconnect"
            disabled={mgr.status !== "connected"}
          >
            <Unplug size={14} />
          </button>
          <button
            onClick={mgr.handleReconnect}
            className="app-bar-button p-2"
            data-tooltip={
              mgr.sshFailure?.kind === "trust_unavailable"
                ? "Retry trust verification"
                : "Reconnect"
            }
            aria-label={
              mgr.sshFailure?.kind === "trust_unavailable"
                ? "Retry trust verification"
                : "Reconnect"
            }
            data-testid="terminal-reconnect"
            disabled={
              mgr.status === "connecting" || mgr.status === "reconnecting"
            }
          >
            <RotateCcw size={14} />
          </button>
          <RecordingButton mgr={mgr} />
          <MacroRecordButton mgr={mgr} />
          <MacroReplayPopover mgr={mgr} />
          <HostKeyPopover mgr={mgr} />
          <SessionConnectionHealthControl
            health={health}
            scope={JSON.stringify([
              mgr.session.id,
              mgr.session.ownerDatabaseId,
              mgr.session.backendSessionId,
              mgr.session.lifecycleActorGeneration,
              mgr.session.lifecycleWriterId,
            ])}
          />
        </>
      )}
      <TotpPopover mgr={mgr} />
      <button
        onClick={mgr.clearTerminal}
        className="app-bar-button p-2"
        data-tooltip="Clear"
        aria-label="Clear"
      >
        <Trash2 size={14} />
      </button>
      <button
        onClick={mgr.toggleFullscreen}
        className="app-bar-button p-2"
        data-tooltip={mgr.isFullscreen ? "Exit fullscreen" : "Fullscreen"}
        aria-label={mgr.isFullscreen ? "Exit fullscreen" : "Fullscreen"}
        aria-pressed={mgr.isFullscreen}
        data-session-fullscreen-trigger={mgr.session.id}
      >
        {mgr.isFullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
      </button>
    </div>
  );
}

export default TerminalToolbar;
