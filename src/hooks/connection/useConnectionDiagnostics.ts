import { useState, useEffect, useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import { Connection } from "../../types/connection/connection";
import { useToastContext } from "../../contexts/ToastContext";
import { useSettings } from "../../contexts/SettingsContext";
import {
  PingResult,
  TracerouteHop,
  PortCheckResult,
  DnsResult,
  IpClassification,
  TcpTimingResult,
  IcmpBlockadeResult,
  ServiceFingerprint,
  TlsCheckResult,
  MtuCheckResult,
  AsymmetricRoutingResult,
  UdpProbeResult,
  IpGeoInfo,
  LeakageDetectionResult,
  DiagnosticResults,
  ProtocolDiagnosticReport,
  initialDiagnosticResults,
  DEFAULT_PROTOCOL_PORTS,
} from "../../types/monitoring/diagnostics";
import { getGlobalHttpProxyUrl } from "../integration/httpProxy";

/* ── Hook ──────────────────────────────────────────────────────── */

export function useConnectionDiagnostics(connection: Connection) {
  const { t } = useTranslation();
  const { toast } = useToastContext();
  const { settings } = useSettings();
  const diag = settings.diagnostics;
  const browserRouteNotice = ["http", "https"].includes(
    connection.protocol.toLowerCase(),
  )
    ? "Run Diagnostics in the active browser tab to test this connection's internal proxy route. Open or retry the browser connection first if no active session is available. Saved configuration can be reviewed here."
    : null;

  /* ── state ── */
  const [results, setResults] = useState<DiagnosticResults>(
    initialDiagnosticResults,
  );
  const [isRunning, setIsRunning] = useState(false);
  const [currentStep, setCurrentStep] = useState("");
  const [protocolReport, setProtocolReport] =
    useState<ProtocolDiagnosticReport | null>(null);
  const [protocolDiagRunning, setProtocolDiagRunning] = useState(false);
  const [protocolDiagError, setProtocolDiagError] = useState<string | null>(
    null,
  );
  const [expandedProtoStep, setExpandedProtoStep] = useState<number | null>(
    null,
  );

  /* ── computed ── */
  const avgPingTime =
    results.pings.length > 0
      ? results.pings
          .filter((p) => p.success && p.time_ms)
          .reduce((sum, p) => sum + (p.time_ms || 0), 0) /
          results.pings.filter((p) => p.success).length || 0
      : 0;

  const pingSuccessRate =
    results.pings.length > 0
      ? (results.pings.filter((p) => p.success).length / results.pings.length) *
        100
      : 0;

  const successfulPings = results.pings.filter((p) => p.success && p.time_ms);

  const jitter =
    successfulPings.length > 1
      ? Math.sqrt(
          successfulPings.reduce(
            (sum, p) => sum + Math.pow((p.time_ms || 0) - avgPingTime, 2),
            0,
          ) /
            (successfulPings.length - 1),
        )
      : 0;

  const pingTimes = successfulPings.map((p) => p.time_ms || 0);
  const maxPing = pingTimes.length > 0 ? Math.max(...pingTimes) : 0;
  const minPing = pingTimes.length > 0 ? Math.min(...pingTimes) : 0;

  /* ── copy to clipboard ── */
  const copyDiagnosticsToClipboard = useCallback(() => {
    const lines: string[] = [
      `=== Connection Diagnostics ===\n`,
      `Connection: ${connection.name}`,
      `Host: ${connection.hostname}`,
      `Protocol: ${connection.protocol}`,
      `Port: ${connection.port || "default"}`,
      ``,
      `--- Network Checks ---`,
      `Internet: ${results.internetCheck}`,
      `Gateway: ${results.gatewayCheck}`,
      `Target Host: ${results.subnetCheck}`,
      ``,
    ];

    if (results.dnsResult) {
      lines.push(`--- DNS Resolution ---`);
      lines.push(`Status: ${results.dnsResult.success ? "Success" : "Failed"}`);
      if (results.dnsResult.success) {
        lines.push(
          `Resolved IPs: ${results.dnsResult.resolved_ips.join(", ")}`,
        );
        if (results.dnsResult.reverse_dns) {
          lines.push(`Reverse DNS: ${results.dnsResult.reverse_dns}`);
        }
        lines.push(
          `Resolution Time: ${results.dnsResult.resolution_time_ms}ms`,
        );
      } else if (results.dnsResult.error) {
        lines.push(`Error: ${results.dnsResult.error}`);
      }
      lines.push(``);
    }

    if (results.ipClassification) {
      lines.push(`--- IP Classification ---`);
      lines.push(`IP: ${results.ipClassification.ip}`);
      lines.push(`Type: ${results.ipClassification.ip_type}`);
      if (results.ipClassification.ip_class)
        lines.push(`Class: ${results.ipClassification.ip_class}`);
      if (results.ipClassification.network_info)
        lines.push(`Network: ${results.ipClassification.network_info}`);
      lines.push(``);
    }

    if (results.pings.length > 0) {
      const sp = results.pings.filter((p) => p.success && p.time_ms);
      const avg =
        sp.length > 0
          ? sp.reduce((s, p) => s + (p.time_ms || 0), 0) / sp.length
          : 0;
      const sr =
        (results.pings.filter((p) => p.success).length / results.pings.length) *
        100;
      lines.push(`--- Ping Results ---`);
      lines.push(`Tests: ${results.pings.length}`);
      lines.push(`Success Rate: ${sr.toFixed(0)}%`);
      lines.push(`Average: ${avg > 0 ? avg.toFixed(1) + "ms" : "N/A"}`);
      lines.push(
        `Individual: ${results.pings.map((p) => (p.success ? p.time_ms + "ms" : "timeout")).join(", ")}`,
      );
      lines.push(``);
    }

    if (results.portCheck) {
      lines.push(`--- Port Check ---`);
      lines.push(`Port: ${results.portCheck.port}`);
      lines.push(`Status: ${results.portCheck.open ? "Open" : "Closed"}`);
      if (results.portCheck.service)
        lines.push(`Service: ${results.portCheck.service}`);
      if (results.portCheck.time_ms)
        lines.push(`Response Time: ${results.portCheck.time_ms}ms`);
      if (results.portCheck.banner)
        lines.push(`Banner: ${results.portCheck.banner}`);
      lines.push(``);
    }

    if (results.traceroute.length > 0) {
      lines.push(`--- Traceroute ---`);
      results.traceroute.forEach((hop) => {
        if (hop.timeout) {
          lines.push(`${hop.hop}. * * * (timeout)`);
        } else {
          lines.push(
            `${hop.hop}. ${hop.ip || "unknown"}${hop.hostname ? ` (${hop.hostname})` : ""} - ${hop.time_ms}ms`,
          );
        }
      });
      lines.push(``);
    }

    if (results.tcpTiming) {
      lines.push(`--- TCP Timing ---`);
      lines.push(`Connect Time: ${results.tcpTiming.connect_time_ms}ms`);
      lines.push(
        `Slow Connection: ${results.tcpTiming.slow_connection ? "Yes" : "No"}`,
      );
      if (results.tcpTiming.error)
        lines.push(`Error: ${results.tcpTiming.error}`);
      lines.push(``);
    }

    if (results.icmpBlockade) {
      lines.push(`--- ICMP Status ---`);
      lines.push(
        `ICMP Allowed: ${results.icmpBlockade.icmp_allowed ? "Yes" : "No"}`,
      );
      lines.push(
        `TCP Reachable: ${results.icmpBlockade.tcp_reachable ? "Yes" : "No"}`,
      );
      lines.push(
        `ICMP Likely Blocked: ${results.icmpBlockade.likely_blocked ? "Yes" : "No"}`,
      );
      lines.push(`Diagnosis: ${results.icmpBlockade.diagnosis}`);
      lines.push(``);
    }

    if (results.serviceFingerprint) {
      lines.push(`--- Service Fingerprint ---`);
      lines.push(`Port: ${results.serviceFingerprint.port}`);
      lines.push(`Service: ${results.serviceFingerprint.service}`);
      if (results.serviceFingerprint.protocol_detected)
        lines.push(
          `Protocol Detected: ${results.serviceFingerprint.protocol_detected}`,
        );
      if (results.serviceFingerprint.version)
        lines.push(`Version: ${results.serviceFingerprint.version}`);
      if (results.serviceFingerprint.banner)
        lines.push(`Banner: ${results.serviceFingerprint.banner}`);
      lines.push(``);
    }

    if (results.mtuCheck) {
      lines.push(`--- MTU Check ---`);
      lines.push(`Path MTU: ${results.mtuCheck.path_mtu || "Unknown"}`);
      lines.push(`Recommended MTU: ${results.mtuCheck.recommended_mtu}`);
      lines.push(
        `Fragmentation Needed: ${results.mtuCheck.fragmentation_needed ? "Yes" : "No"}`,
      );
      lines.push(``);
    }

    if (results.tlsCheck) {
      lines.push(`--- TLS Check ---`);
      lines.push(
        `TLS Supported: ${results.tlsCheck.tls_supported ? "Yes" : "No"}`,
      );
      if (results.tlsCheck.tls_version)
        lines.push(`TLS Version: ${results.tlsCheck.tls_version}`);
      lines.push(
        `Certificate Valid: ${results.tlsCheck.certificate_valid ? "Yes" : "No"}`,
      );
      if (results.tlsCheck.certificate_subject)
        lines.push(
          `Certificate Subject: ${results.tlsCheck.certificate_subject}`,
        );
      if (results.tlsCheck.certificate_expiry)
        lines.push(
          `Certificate Expiry: ${results.tlsCheck.certificate_expiry}`,
        );
      lines.push(`Handshake Time: ${results.tlsCheck.handshake_time_ms}ms`);
      if (results.tlsCheck.error)
        lines.push(`Error: ${results.tlsCheck.error}`);
      lines.push(``);
    }

    if (results.asymmetricRouting) {
      lines.push(`--- Asymmetric Routing Detection ---`);
      lines.push(
        `Asymmetry Detected: ${results.asymmetricRouting.asymmetry_detected ? "Yes" : "No"}`,
      );
      lines.push(`Confidence: ${results.asymmetricRouting.confidence}`);
      lines.push(`Path Stability: ${results.asymmetricRouting.path_stability}`);
      if (results.asymmetricRouting.latency_variance != null)
        lines.push(
          `Latency Variance: ${results.asymmetricRouting.latency_variance.toFixed(2)}ms`,
        );
      if (results.asymmetricRouting.ttl_analysis.received_ttl)
        lines.push(
          `TTL: ${results.asymmetricRouting.ttl_analysis.received_ttl} (${results.asymmetricRouting.ttl_analysis.ttl_consistent ? "consistent" : "varies"})`,
        );
      if (results.asymmetricRouting.notes.length > 0)
        lines.push(`Notes: ${results.asymmetricRouting.notes.join("; ")}`);
      lines.push(``);
    }

    if (results.udpProbe) {
      lines.push(`--- UDP Probe ---`);
      lines.push(`Port: ${results.udpProbe.port}`);
      lines.push(
        `Response Received: ${results.udpProbe.response_received ? "Yes" : "No"}`,
      );
      if (results.udpProbe.response_type)
        lines.push(`Response Type: ${results.udpProbe.response_type}`);
      if (results.udpProbe.latency_ms)
        lines.push(`Latency: ${results.udpProbe.latency_ms}ms`);
      if (results.udpProbe.error)
        lines.push(`Error: ${results.udpProbe.error}`);
      lines.push(``);
    }

    if (results.ipGeoInfo) {
      lines.push(`--- IP Geolocation ---`);
      lines.push(`IP: ${results.ipGeoInfo.ip}`);
      if (results.ipGeoInfo.asn)
        lines.push(
          `ASN: AS${results.ipGeoInfo.asn}${results.ipGeoInfo.asn_org ? ` (${results.ipGeoInfo.asn_org})` : ""}`,
        );
      if (results.ipGeoInfo.country)
        lines.push(
          `Country: ${results.ipGeoInfo.country}${results.ipGeoInfo.country_code ? ` (${results.ipGeoInfo.country_code})` : ""}`,
        );
      if (results.ipGeoInfo.city)
        lines.push(
          `City: ${results.ipGeoInfo.city}${results.ipGeoInfo.region ? `, ${results.ipGeoInfo.region}` : ""}`,
        );
      if (results.ipGeoInfo.isp) lines.push(`ISP: ${results.ipGeoInfo.isp}`);
      if (results.ipGeoInfo.is_datacenter) lines.push(`Datacenter IP: Yes`);
      lines.push(`Source: ${results.ipGeoInfo.source}`);
      lines.push(``);
    }

    if (results.leakageDetection) {
      lines.push(`--- Proxy/VPN Leakage Detection ---`);
      lines.push(`Overall Status: ${results.leakageDetection.overall_status}`);
      lines.push(
        `DNS Leak Detected: ${results.leakageDetection.dns_leak_detected ? "Yes" : "No"}`,
      );
      lines.push(
        `IP Mismatch: ${results.leakageDetection.ip_mismatch_detected ? "Yes" : "No"}`,
      );
      if (results.leakageDetection.detected_public_ip)
        lines.push(`Public IP: ${results.leakageDetection.detected_public_ip}`);
      if (results.leakageDetection.dns_servers_detected.length > 0)
        lines.push(
          `DNS Servers: ${results.leakageDetection.dns_servers_detected.join(", ")}`,
        );
      if (results.leakageDetection.notes.length > 0)
        lines.push(`Notes: ${results.leakageDetection.notes.join("; ")}`);
      lines.push(``);
    }

    if (protocolReport) {
      lines.push(
        `--- ${protocolReport.protocol.toUpperCase()} Deep Diagnostics ---`,
      );
      lines.push(`Host: ${protocolReport.host}:${protocolReport.port}`);
      if (protocolReport.resolvedIp)
        lines.push(`Resolved IP: ${protocolReport.resolvedIp}`);
      lines.push(`Total Duration: ${protocolReport.totalDurationMs}ms`);
      protocolReport.steps.forEach((step) => {
        lines.push(
          `  [${step.status.toUpperCase()}] ${step.name}: ${step.message} (${step.durationMs}ms)`,
        );
        if (step.detail) lines.push(`    Detail: ${step.detail}`);
      });
      lines.push(`Summary: ${protocolReport.summary}`);
      if (protocolReport.rootCauseHint)
        lines.push(`Root Cause: ${protocolReport.rootCauseHint}`);
      lines.push(``);
    }

    lines.push(`Generated: ${new Date().toISOString()}`);

    navigator.clipboard
      .writeText(lines.join("\n"))
      .then(() => {
        toast.success(
          t("diagnostics.copiedToClipboard", "Diagnostics copied to clipboard"),
        );
      })
      .catch(() => {
        toast.error(t("diagnostics.copyFailed", "Failed to copy to clipboard"));
      });
  }, [connection, results, protocolReport, t, toast]);

  /* ── run diagnostics ── */
  const runDiagnostics = useCallback(async () => {
    setIsRunning(true);
    setResults(initialDiagnosticResults);
    setProtocolReport(null);
    setProtocolDiagError(null);
    setExpandedProtoStep(null);
    let resolvedDnsIp: string | undefined;

    const isTauri =
      typeof window !== "undefined" &&
      Boolean((window as any).__TAURI__ || (window as any).__TAURI_INTERNALS__);

    if (!isTauri) {
      setResults({
        ...initialDiagnosticResults,
        internetCheck: "failed",
        gatewayCheck: "failed",
        subnetCheck: "failed",
      });
      setIsRunning(false);
      return;
    }

    // General probes have no native browser identity or private relay lease.
    // Never send direct DNS/ICMP/TCP/HTTP probes around that browser's route.
    if (browserRouteNotice) {
      setProtocolReport({
        host: connection.hostname,
        port:
          connection.port ||
          (connection.protocol.toLowerCase() === "https" ? 443 : 80),
        protocol: connection.protocol,
        resolvedIp: null,
        steps: [
          {
            name: "Browser route",
            status: "info",
            message: browserRouteNotice,
            durationMs: 0,
            detail: null,
          },
        ],
        summary: browserRouteNotice,
        rootCauseHint: null,
        totalDurationMs: 0,
      });
      setIsRunning(false);
      setCurrentStep("");
      return;
    }

    try {
      setCurrentStep(t("diagnostics.runningAll", "Running diagnostics..."));
      const port =
        connection.port ||
        DEFAULT_PROTOCOL_PORTS[connection.protocol.toLowerCase()] ||
        22;

      // ── MAXIMUM PARALLELISM ──────────────────────────────────────
      // All independent diagnostic groups launch simultaneously.
      // Results stream in as each completes — the UI updates live.
      // Only sequential pings run one-at-a-time (by nature).

      /* Thread 1: Internet & Gateway connectivity */
      const networkChecksPromise = Promise.allSettled([
        invoke<PingResult>("ping_host_detailed", {
          host: "8.8.8.8",
          count: 1,
          timeoutSecs: diag.pingTimeoutSecs,
        }),
        invoke<PingResult>("ping_gateway", {
          timeout_secs: diag.pingTimeoutSecs,
        }),
      ]).then(([internetRes, gatewayRes]) => {
        setResults((prev) => ({
          ...prev,
          internetCheck:
            internetRes.status === "fulfilled" && internetRes.value.success
              ? "success"
              : "failed",
          gatewayCheck:
            gatewayRes.status === "fulfilled" && gatewayRes.value.success
              ? "success"
              : "failed",
        }));
      });

      /* Thread 2: DNS + target ping + port check + IP classification */
      const targetChecksPromise = Promise.allSettled([
        invoke<DnsResult>("dns_lookup", {
          host: connection.hostname,
          timeoutSecs: diag.pingTimeoutSecs,
        }),
        invoke<PingResult>("ping_host_detailed", {
          host: connection.hostname,
          count: 1,
          timeoutSecs: diag.pingTimeoutSecs,
        }),
        invoke<PortCheckResult>("check_port", {
          host: connection.hostname,
          port,
          timeoutSecs: diag.portCheckTimeoutSecs,
        }),
      ]).then(async ([dnsRes, subnetRes, portRes]) => {
        if (dnsRes.status === "fulfilled") {
          const dnsResult = dnsRes.value;
          setResults((prev) => ({ ...prev, dnsResult }));
          resolvedDnsIp = dnsResult.resolved_ips[0];
          if (dnsResult.success && dnsResult.resolved_ips.length > 0) {
            try {
              const classification = await invoke<IpClassification>(
                "classify_ip",
                { ip: dnsResult.resolved_ips[0] },
              );
              setResults((prev) => ({
                ...prev,
                ipClassification: classification,
              }));
            } catch {
              /* optional */
            }
          }
        } else {
          try {
            const classification = await invoke<IpClassification>(
              "classify_ip",
              { ip: connection.hostname },
            );
            setResults((prev) => ({
              ...prev,
              ipClassification: classification,
            }));
          } catch {
            /* not a valid IP */
          }
        }
        setResults((prev) => ({
          ...prev,
          subnetCheck:
            subnetRes.status === "fulfilled" && subnetRes.value.success
              ? "success"
              : "failed",
        }));
        if (portRes.status === "fulfilled") {
          setResults((prev) => ({ ...prev, portCheck: portRes.value }));
        } else {
          setResults((prev) => ({
            ...prev,
            portCheck: { port, open: false, time_ms: undefined },
          }));
        }
      });

      /* Thread 3: Traceroute (long-running, independent) */
      const traceroutePromise = invoke<TracerouteHop[]>("traceroute", {
        host: connection.hostname,
        maxHops: diag.tracerouteMaxHops,
        timeoutSecs: diag.tracerouteTimeoutSecs,
      })
        .then((r) => setResults((prev) => ({ ...prev, traceroute: r })))
        .catch((e) => console.error("Traceroute failed:", e));

      /* Thread 4: Advanced diagnostics — TCP timing, ICMP, fingerprint, TLS, MTU */
      const advancedChecksPromise = Promise.allSettled([
        invoke<TcpTimingResult>("tcp_connection_timing", {
          host: connection.hostname,
          port,
          timeoutSecs: diag.tcpTimingTimeoutSecs,
        }),
        diag.icmpBlockadeEnabled
          ? invoke<IcmpBlockadeResult>("detect_icmp_blockade", {
              host: connection.hostname,
              port,
            })
          : Promise.resolve(null),
        diag.serviceFingerprintEnabled
          ? invoke<ServiceFingerprint>("fingerprint_service", {
              host: connection.hostname,
              port,
            })
          : Promise.resolve(null),
        diag.tlsCheckEnabled &&
        ([443, 8443, 993, 995, 465, 636].includes(port) ||
          connection.protocol === "https")
          ? invoke<TlsCheckResult>("check_tls", {
              host: connection.hostname,
              port,
            })
          : Promise.resolve(null),
        diag.mtuCheckEnabled
          ? invoke<MtuCheckResult>("check_mtu", { host: connection.hostname })
          : Promise.resolve(null),
      ]).then(([tcpRes, icmpRes, fingerprintRes, tlsRes, mtuRes]) => {
        setResults((prev) => ({
          ...prev,
          tcpTiming: tcpRes.status === "fulfilled" ? tcpRes.value : null,
          icmpBlockade: icmpRes.status === "fulfilled" ? icmpRes.value : null,
          serviceFingerprint:
            fingerprintRes.status === "fulfilled" ? fingerprintRes.value : null,
          tlsCheck: tlsRes.status === "fulfilled" ? tlsRes.value : null,
          mtuCheck: mtuRes.status === "fulfilled" ? mtuRes.value : null,
        }));
      });

      /* Thread 5: Extended diagnostics — routing, geo, UDP, leakage */
      const targetIp = connection.hostname; // best-effort, DNS might not have resolved yet
      const udpPorts: Record<string, number> = {
        dns: 53,
        ntp: 123,
        snmp: 161,
        tftp: 69,
        dhcp: 67,
      };
      const udpPort =
        udpPorts[connection.protocol.toLowerCase()] ||
        ([53, 123, 161, 162, 69, 67, 68, 500].includes(port) ? port : null);
      const configuredProxyHost = connection.security?.proxy?.host;
      const usesProxyPath = Boolean(
        connection.security?.proxy?.enabled ||
        connection.proxyChainId ||
        connection.proxyProfileId ||
        connection.tunnelProfileId ||
        connection.tunnelChainId ||
        connection.connectionChainId,
      );

      const extendedChecksPromise = Promise.allSettled([
        diag.asymmetricRoutingEnabled
          ? invoke<AsymmetricRoutingResult>("detect_asymmetric_routing", {
              host: connection.hostname,
              sampleCount: diag.asymmetricRoutingSamples,
            })
          : Promise.resolve(null),
        diag.ipGeoEnabled
          ? invoke<IpGeoInfo>("lookup_ip_geo", { ip: targetIp })
          : Promise.resolve(null),
        diag.udpProbeEnabled && udpPort
          ? invoke<UdpProbeResult>("probe_udp_port", {
              host: connection.hostname,
              port: udpPort,
              timeoutMs: diag.udpProbeTimeoutMs,
            })
          : Promise.resolve(null),
        diag.leakageDetectionEnabled && usesProxyPath
          ? invoke<LeakageDetectionResult>("detect_proxy_leakage", {
              expectedExitIp: configuredProxyHost,
            })
          : Promise.resolve(null),
      ]).then(([asymmetricRes, geoRes, udpRes, leakageRes]) => {
        setResults((prev) => ({
          ...prev,
          asymmetricRouting:
            asymmetricRes.status === "fulfilled" ? asymmetricRes.value : null,
          ipGeoInfo: geoRes.status === "fulfilled" ? geoRes.value : null,
          udpProbe: udpRes.status === "fulfilled" ? udpRes.value : null,
          leakageDetection:
            leakageRes.status === "fulfilled" ? leakageRes.value : null,
        }));
      });

      /* Thread 6: Protocol-specific deep diagnostics (can run in parallel with everything) */
      const proto = connection.protocol.toLowerCase();
      const protocolPromise = (async () => {
        if (!diag.protocolDiagEnabled) return;
        if (!["ssh", "http", "https", "rdp"].includes(proto)) return;
        setProtocolDiagRunning(true);
        setProtocolDiagError(null);
        try {
          let report: ProtocolDiagnosticReport | null = null;
          if (proto === "ssh") {
            report = await invoke<ProtocolDiagnosticReport>(
              "diagnose_ssh_connection",
              {
                host: connection.hostname,
                port,
                username: connection.username || "",
                password: connection.password || null,
                privateKeyPath: connection.privateKey || null,
                privateKeyPassphrase: null,
                connectTimeoutSecs: diag.protocolDiagTimeoutSecs,
              },
            );
          } else if (proto === "http" || proto === "https") {
            report = await invoke<ProtocolDiagnosticReport>(
              "diagnose_http_connection",
              {
                host: connection.hostname,
                port,
                useTls: proto === "https",
                path: "/",
                method: "GET",
                expectedStatus: null,
                connectTimeoutSecs: diag.protocolDiagTimeoutSecs,
                verifySsl: true,
                proxyUrl: getGlobalHttpProxyUrl(),
              },
            );
          } else if (proto === "rdp") {
            // Pass the connection's REAL RDP settings under the `rdpSettings` key.
            // The backend command param is `rdp_settings` (no serde rename_all on the
            // command), so Tauri's default snake->camel mapping expects the JS key
            // `rdpSettings`. The previous `settings: null` key was silently dropped,
            // so the probe always ran against DEFAULT TLS/CredSSP/32bpp instead of the
            // connection's configured security/display profile. `RDPConnectionSettings`
            // deserializes directly into the backend `RdpSettingsPayload` (camelCase),
            // mirroring how `connect_rdp` is invoked. When the connection has no RDP
            // settings, send an empty object so the backend applies its own defaults
            // rather than receiving a dropped/absent arg.
            report = await invoke<ProtocolDiagnosticReport>(
              "diagnose_rdp_connection",
              {
                host: connection.hostname,
                port,
                username: connection.username || "",
                password: connection.password || "",
                domain: connection.domain || null,
                rdpSettings: connection.rdpSettings ?? {},
              },
            );
          }
          setProtocolReport(report);
        } catch (err) {
          setProtocolDiagError(String(err));
        } finally {
          setProtocolDiagRunning(false);
        }
      })();

      // Wait for ALL threads to complete (they run in parallel)
      await Promise.all([
        networkChecksPromise,
        targetChecksPromise,
        traceroutePromise,
        advancedChecksPromise,
        extendedChecksPromise,
        protocolPromise,
      ]);

      /* Thread 7: Sequential pings (must be serial for timing accuracy) */
      setCurrentStep(t("diagnostics.runningPings", "Running ping tests..."));
      const pings: PingResult[] = [];
      for (let i = 0; i < diag.pingCount; i++) {
        try {
          const pingResult = await invoke<PingResult>("ping_host_detailed", {
            host: connection.hostname,
            count: 1,
            timeoutSecs: diag.pingTimeoutSecs,
          });
          pings.push(pingResult);
          setResults((prev) => ({ ...prev, pings: [...pings] }));
        } catch (error) {
          pings.push({ success: false, error: String(error) });
          setResults((prev) => ({ ...prev, pings: [...pings] }));
        }
        await new Promise((resolve) =>
          setTimeout(resolve, diag.pingIntervalMs),
        );
      }

      // Protocol diagnostics already ran in parallel above (Thread 6)
    } catch (error) {
      console.error("Diagnostics failed:", error);
    } finally {
      setIsRunning(false);
      setCurrentStep("");
    }
  }, [connection, t, diag, browserRouteNotice]);

  /* ── auto-run on mount ── */
  useEffect(() => {
    if (diag.autoRunOnOpen) {
      runDiagnostics();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps, react/exhaustive-deps -- mount-only: auto-run diagnostics once
  }, []);

  return {
    /* state */
    browserRouteNotice,
    results,
    isRunning,
    currentStep,
    protocolReport,
    protocolDiagRunning,
    protocolDiagError,
    expandedProtoStep,
    setExpandedProtoStep,
    /* computed */
    avgPingTime,
    pingSuccessRate,
    successfulPings,
    jitter,
    pingTimes,
    maxPing,
    minPing,
    /* actions */
    runDiagnostics,
    copyDiagnosticsToClipboard,
  };
}

export type DiagnosticsMgr = ReturnType<typeof useConnectionDiagnostics>;
