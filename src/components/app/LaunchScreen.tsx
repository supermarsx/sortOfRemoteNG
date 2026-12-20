import { APP_VERSION } from "../../generated/version";

interface LaunchScreenProps {
  status?: string;
  progress?: number;
  tagline?: string;
  leaving?: boolean;
}

// This also renders before the app and its translation providers have loaded.
export function LaunchScreen({
  status = "Starting up…",
  progress,
  tagline = "Remote Connection Manager",
  leaving = false,
}: LaunchScreenProps) {
  const value =
    progress !== undefined && Number.isFinite(progress)
      ? Math.max(0, Math.min(100, Math.round(progress)))
      : undefined;

  return (
    <div className="sor-launch" data-leaving={leaving}>
      <div className="launch-body">
        <div className="launch-mark" aria-hidden="true">
          <img
            src="/favicon.ico"
            width={52}
            height={52}
            alt=""
            draggable={false}
          />
        </div>
        <h1 className="launch-title">
          sortOf<span className="accent">Remote</span>NG
        </h1>
        <p className="launch-tagline">{tagline}</p>
        <div
          className="launch-track"
          role="progressbar"
          aria-label="sortOfRemoteNG"
          aria-valuenow={value}
        >
          <div
            className="launch-fill"
            style={value === undefined ? undefined : { width: `${value}%` }}
          />
        </div>
        <div className="launch-status">
          <span role="status">{status}</span>
          {value !== undefined && (
            <span className="launch-percent" aria-hidden="true">
              {value}%
            </span>
          )}
        </div>
        <span className="launch-version">v{APP_VERSION}</span>
      </div>
    </div>
  );
}
