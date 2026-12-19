import { ChevronRight } from "lucide-react";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type JSX,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import {
  Button,
  NumberTicker,
  Segmented,
  useRetainedValue,
  useSmoothValue,
} from "@/my/ui";
import type {
  ResourceMonitorPoint,
  ResourceMonitorSettings,
  ResourceMonitorSnapshot,
  ResourceMonitorWindowMinutes,
} from "@shared/resource-monitor";
import {
  MOTION_TOOLTIP_EXIT_MS,
  usePresence,
} from "@workspace/controls/presence";
import {
  formatBytes,
  formatBytesPair,
  formatBytesParts,
  formatClockLabel,
  formatClockWithSeconds,
  formatCpu,
  formatCpuParts,
  formatGhz,
  tierLabel,
} from "./format";
import "./resource-telemetry.css";

export type TelemetryMetric = "cpu" | "memory" | "agent" | "app" | "all";
type Series = Exclude<TelemetryMetric, "all">;
const series: readonly Series[] = ["cpu", "memory", "agent", "app"];

interface TelemetryProps {
  snapshot: ResourceMonitorSnapshot;
  settings: ResourceMonitorSettings;
  windowMinutes: ResourceMonitorWindowMinutes;
  compact?: boolean;
  metric: TelemetryMetric;
  onMetricChange: (metric: TelemetryMetric) => void;
  onWindowChange: (minutes: ResourceMonitorWindowMinutes) => void;
}

const fields = {
  cpu: "cpuPercent",
  memory: "memoryPercent",
  agent: "agentCpuPercent",
  app: "appCpuPercent",
} as const;
const labels = { cpu: "CPU", memory: "内存", agent: "Agent", app: "应用" };
const titles = {
  cpu: "系统 CPU",
  memory: "系统内存",
  agent: "Agent CPU",
  app: "应用 CPU",
  all: "负载",
};
const windows = [10, 30, 60] as const;
const fullTicks = [0, 25, 50, 75, 100];
const compactTicks = [0, 50, 100];

function polar(percent: number, radius: number): string {
  const angle = ((140 + 2.6 * percent) * Math.PI) / 180;
  return `${56 + radius * Math.cos(angle)} ${56 + radius * Math.sin(angle)}`;
}

const marks = Array.from(
  { length: 41 },
  (_, i) => `M${polar(i * 2.5, i % 5 === 0 ? 48 : 50)}L${polar(i * 2.5, 53)}`,
).join("");

function arc(percent: number): string {
  return `M${polar(0, 41.5)}A41.5 41.5 0 ${percent * 2.6 > 180 ? 1 : 0} 1 ${polar(percent, 41.5)}`;
}

function DialFace({
  level,
  threshold,
  inspecting,
}: {
  level: number;
  threshold?: number;
  inspecting: boolean;
}): JSX.Element {
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const target = Math.min(100, Math.max(0, level));
  const smooth = useSmoothValue(ready ? target : 0, { disabled: inspecting });
  const percent = inspecting ? target : smooth;

  return (
    <svg
      viewBox="0 0 112 96"
      fill="none"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path
        d={marks}
        stroke="var(--my-txt-tertiary)"
        strokeOpacity=".53"
        strokeWidth="1.1"
      />
      <path d={arc(100)} stroke="var(--my-border-subtle-1)" strokeWidth="6.5" />
      {percent > 0 && (
        <>
          <path d={arc(percent)} stroke="currentColor" strokeWidth="6.5" />
          <circle
            transform={`translate(${polar(percent, 41.5)})`}
            r="2"
            fill="var(--my-bg-panel)"
          />
        </>
      )}
      {threshold != null && (
        <path
          d={`M${polar(threshold, 47)}L${polar(threshold, 54)}`}
          stroke="var(--my-txt-warning-primary)"
          strokeWidth="2"
        />
      )}
    </svg>
  );
}

interface Dial {
  key: Series | "loop";
  name: string;
  reading: { value: string; unit: string };
  level: number;
  threshold?: number;
  note: string;
  detail?: string;
}

function getDials(
  snapshot: ResourceMonitorSnapshot,
  settings: ResourceMonitorSettings,
  compact: boolean,
  point?: ResourceMonitorPoint,
): Dial[] {
  const { cpu, memory, runtime, daemon } = snapshot;
  const cpuLoad = point?.cpuPercent ?? cpu.percent;
  const memoryLoad = point?.memoryPercent ?? memory.percent;
  const latest = point ?? snapshot.history.at(-1);
  const cores = `${cpu.cores} 逻辑核`;
  const speed = formatGhz(cpu.speedMhz);
  const used = point
    ? (memory.totalBytes * memoryLoad) / 100
    : memory.usedBytes;
  const dials: Dial[] = [
    {
      key: "cpu",
      name: compact ? "CPU" : titles.cpu,
      reading: formatCpuParts(cpuLoad),
      level: cpuLoad,
      threshold: settings.cpuAlertThreshold,
      note: compact && !point && speed ? speed : cores,
      detail: cpu.corePercents.length
        ? `单核峰值 ${formatCpu(Math.max(...cpu.corePercents))}`
        : speed,
    },
    {
      key: "memory",
      name: compact ? "内存" : titles.memory,
      reading: formatCpuParts(memoryLoad),
      level: memoryLoad,
      threshold: settings.memoryAlertThreshold,
      note: formatBytesPair(used, memory.totalBytes),
      detail: `可用 ${formatBytes(memory.freeBytes)}`,
    },
  ];
  if (compact) {
    const count = point?.activeAgentCount ?? runtime.agentProcessCount;
    dials.push({
      key: "agent",
      name: "Agent",
      level: latest?.agentCpuPercent ?? 0,
      reading: formatCpuParts(latest?.agentCpuPercent),
      note: `${count} 个活跃进程`,
    });
    return dials;
  }

  const bytes = memory.appMemoryBytes + memory.agentMemoryBytes;
  const share = memory.totalBytes > 0 ? (bytes / memory.totalBytes) * 100 : 0;
  const latency = runtime.mainLatencyMs;
  const daemonStatus =
    daemon.running && daemon.pid != null ? `PID ${daemon.pid}` : "未连接";
  dials.push(
    {
      key: "app",
      name: "应用内存",
      reading: formatBytesParts(bytes),
      level: share,
      note: `${snapshot.entries.length} 个监控进程`,
      detail: `占总内存 ${share.toFixed(1)}%`,
    },
    {
      key: "loop",
      name: "事件循环",
      reading: { value: latency.toFixed(1), unit: "ms" },
      level: (latency / 60) * 100,
      threshold: (35 / 60) * 100,
      note: daemonStatus,
      detail: snapshot.paused ? "已暂停" : `潮汐 ${tierLabel(snapshot.tier)}`,
    },
  );
  return dials;
}

// Keep both extrema in time order for each series. The cursor and statistics use every sample.
function buildSeries(
  points: ResourceMonitorPoint[],
  key: Series,
  start: number,
  duration: number,
  buckets: number,
) {
  const field = fields[key];
  let peak = 0;
  let sum = 0;
  let low = 0;
  let high = 0;
  let bucket = -1;
  const indices = new Set<number>();
  for (let i = 0; i < points.length; i++) {
    const point = points[i];
    const value = point[field];
    sum += value;
    peak = Math.max(peak, value);
    const next = Math.floor(((point.atMs - start) / duration) * buckets);
    if (next !== bucket) {
      indices.add(Math.min(low, high));
      indices.add(Math.max(low, high));
      low = high = i;
      bucket = next;
    }
    if (value < points[low][field]) low = i;
    if (value > points[high][field]) high = i;
  }
  if (points.length) {
    indices.add(Math.min(low, high));
    indices.add(Math.max(low, high));
    indices.add(points.length - 1);
  }

  let path = "";
  let lastX = 0;
  let lastY = 0;
  for (const index of indices) {
    const point = points[index];
    const x = Math.round(((point.atMs - start) / duration) * 10000) / 10;
    const y = 100 - point[field];
    const middle = (lastX + x) / 2;
    path += path
      ? `C${middle} ${lastY} ${middle} ${y} ${x} ${y}`
      : `M${x} ${y}`;
    lastX = x;
    lastY = y;
  }
  const firstX = points.length
    ? ((points[0].atMs - start) / duration) * 1000
    : 0;
  return {
    key,
    path,
    area: `${path}L${lastX} 100H${firstX}Z`,
    peak,
    average: sum / points.length,
  };
}

function nearestIndex(points: ResourceMonitorPoint[], time: number): number {
  let left = 0;
  let right = points.length - 1;
  while (left < right) {
    const middle = Math.floor((left + right) / 2);
    if (points[middle].atMs < time) left = middle + 1;
    else right = middle;
  }
  return left && time - points[left - 1].atMs < points[left].atMs - time
    ? left - 1
    : left;
}

export function ResourceTelemetry({
  snapshot,
  settings,
  windowMinutes,
  compact = false,
  metric,
  onMetricChange,
  onWindowChange,
}: TelemetryProps): JSX.Element {
  const id = useId();
  const selectedDial = useRef<HTMLButtonElement>(null);
  const [hidden, setHidden] = useState<Series[]>([]);
  const [highlight, setHighlight] = useState<Series>();
  const [cursorTime, setCursorTime] = useState<number>();
  const duration = windowMinutes * 60_000;
  const start = snapshot.capturedAtMs - duration;
  const points = useMemo(
    () =>
      snapshot.history.filter(
        (point) => point.atMs >= start && point.atMs <= snapshot.capturedAtMs,
      ),
    [snapshot.history, snapshot.capturedAtMs, start],
  );
  const lines = useMemo(
    () =>
      series.map((key) =>
        buildSeries(points, key, start, duration, compact ? 76 : 160),
      ),
    [points, start, duration, compact],
  );
  const visible = lines.filter(({ key }) => {
    if (compact) return key !== "app" || metric === "app";
    return metric === "all" ? !hidden.includes(key) : key === metric;
  });
  const primary = visible.find((line) => line.key === metric) ?? visible[0];
  const threshold =
    primary.key === "cpu"
      ? settings.cpuAlertThreshold
      : primary.key === "memory"
        ? settings.memoryAlertThreshold
        : undefined;
  const referenceThresholds = compact
    ? threshold == null
      ? []
      : [{ key: primary.key, value: threshold }]
    : metric === "all"
      ? [
          { key: "cpu" as const, value: settings.cpuAlertThreshold },
          { key: "memory" as const, value: settings.memoryAlertThreshold },
        ]
      : threshold == null
        ? []
        : [{ key: primary.key, value: threshold }];
  const ticks = compact ? compactTicks : fullTicks;
  const latest = points.at(-1);
  const cursor =
    cursorTime != null && cursorTime >= start && points.length
      ? nearestIndex(points, cursorTime)
      : undefined;
  const current = cursor == null ? undefined : points[cursor];
  const presence = usePresence(!!current, MOTION_TOOLTIP_EXIT_MS);
  const marker = useRetainedValue(current);
  const markerX = marker ? ((marker.atMs - start) / duration) * 100 : 0;
  const dials = getDials(
    snapshot,
    settings,
    compact,
    compact ? current : undefined,
  );
  const title = `${titles[metric]}趋势`;
  const active = current ?? latest;
  const readout =
    active &&
    visible
      .map(({ key }) => `${labels[key]} ${formatCpu(active[fields[key]])}`)
      .join("，");
  const scan = snapshot.runtime.osScanEnabled
    ? snapshot.runtime.osScanError
      ? "已降级"
      : "正常"
    : "已关闭";

  useEffect(() => {
    setCursorTime(undefined);
    setHighlight(undefined);
  }, [windowMinutes, metric]);

  function inspect(event: PointerEvent<HTMLDivElement>): void {
    if (!points.length) return;
    const { left, width } = event.currentTarget.getBoundingClientRect();
    if (!width) return;
    const time = start + ((event.clientX - left) / width) * duration;
    setCursorTime(points[nearestIndex(points, time)].atMs);
  }

  function navigate(event: KeyboardEvent<HTMLDivElement>): void {
    if (!points.length) return;
    const last = points.length - 1;
    let index = cursor ?? last;
    switch (event.key) {
      case "ArrowLeft":
      case "ArrowDown":
        index = Math.max(0, index - 1);
        break;
      case "ArrowRight":
      case "ArrowUp":
        index = Math.min(last, index + 1);
        break;
      case "Home":
        index = 0;
        break;
      case "End":
        index = last;
        break;
      case "Escape":
        if (!current) return;
        event.stopPropagation();
        setCursorTime(undefined);
        return;
      default:
        return;
    }
    event.preventDefault();
    setCursorTime(points[index].atMs);
  }

  const stats = (
    <span className="my-rt-stats">
      {(compact || metric === "all") && labels[primary.key]} 峰值{" "}
      <b>{latest ? formatCpu(primary.peak) : "—"}</b>
      {compact ? " · " : "　"}均值 <b>{formatCpu(primary.average)}</b>
    </span>
  );

  return (
    <section className="my-rt" data-compact={compact} aria-label="核心资源指标">
      <div className="my-rt-dials">
        {dials.map(({ key, name, reading, level, threshold, note, detail }) => {
          const alert = threshold != null && level >= threshold;
          const warning =
            key === "loop" ? "延迟偏高" : `已达 ${threshold}% 告警线`;
          const content = (
            <>
              <span className="my-rt-face">
                <DialFace
                  level={level}
                  threshold={threshold}
                  inspecting={compact && !!current}
                />
                <span className="my-rt-reading">
                  {compact && current ? (
                    reading.value
                  ) : (
                    <NumberTicker value={reading.value} />
                  )}
                  <small>{reading.unit}</small>
                </span>
                {compact && <span className="my-rt-label">{name}</span>}
              </span>
              <span className="my-rt-copy">
                {!compact && <span className="my-item-title">{name}</span>}
                <span>{compact && alert ? warning : note}</span>
                {!compact && <span>{alert ? warning : detail}</span>}
              </span>
            </>
          );
          if (key === "loop") {
            return (
              <div
                key={key}
                className="my-rm-card my-rt-dial"
                data-series={key}
                data-alert={alert}
              >
                {content}
              </div>
            );
          }
          const selected = metric === key;
          return (
            <button
              type="button"
              key={key}
              className={compact ? "my-rt-dial" : "my-rm-card my-rt-dial"}
              ref={selected ? selectedDial : undefined}
              data-series={key}
              data-alert={alert}
              aria-pressed={selected}
              aria-controls={id}
              aria-label={`${name} ${reading.value}${reading.unit}，${note}，${alert ? warning : ""}${titles[key]}趋势`}
              onClick={() => onMetricChange(!compact && selected ? "all" : key)}
            >
              {content}
            </button>
          );
        })}
      </div>
      <section
        className={compact ? "my-rt-chart" : "my-rm-card my-rt-chart"}
        aria-label={title}
      >
        <div className="my-rt-toolbar">
          {compact ? (
            stats
          ) : (
            <div className="my-rt-heading">
              <h3>{title}</h3>
              {metric !== "all" && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    selectedDial.current?.focus({ preventScroll: true });
                    setHidden([]);
                    onMetricChange("all");
                  }}
                >
                  全部趋势 <ChevronRight size={13} aria-hidden="true" />
                </Button>
              )}
            </div>
          )}
          {!compact && metric === "all" && (
            <div className="my-rt-legend" role="group" aria-label="图表序列">
              {series.map((key) => {
                const shown = !hidden.includes(key);
                return (
                  <button
                    type="button"
                    key={key}
                    data-series={key}
                    aria-pressed={shown}
                    aria-controls={id}
                    disabled={shown && visible.length === 1}
                    onMouseEnter={() => setHighlight(key)}
                    onMouseLeave={() => setHighlight(undefined)}
                    onFocus={() => setHighlight(key)}
                    onBlur={() => setHighlight(undefined)}
                    onClick={() =>
                      setHidden(
                        shown
                          ? [...hidden, key]
                          : hidden.filter((value) => value !== key),
                      )
                    }
                  >
                    {labels[key]} <b>{formatCpu(active?.[fields[key]])}</b>
                  </button>
                );
              })}
            </div>
          )}
          <Segmented
            value={String(windowMinutes)}
            size="sm"
            ariaLabel="趋势时间范围"
            className={compact ? "my-rm-seg-inline is-sm" : "my-rm-seg-inline"}
          >
            {windows.map((minutes) => (
              <button
                key={minutes}
                type="button"
                className="my-segment my-segment-label"
                aria-pressed={minutes === windowMinutes}
                onClick={() => onWindowChange(minutes)}
              >
                {minutes === 60
                  ? compact
                    ? "1 时"
                    : "1 小时"
                  : `${minutes} 分`}
              </button>
            ))}
          </Segmented>
        </div>

        <div
          id={id}
          className="my-rt-plot"
          tabIndex={latest ? 0 : -1}
          role="slider"
          aria-label={title}
          aria-disabled={!latest}
          aria-valuemin={0}
          aria-valuemax={Math.max(0, points.length - 1)}
          aria-valuenow={cursor ?? Math.max(0, points.length - 1)}
          aria-valuetext={
            active
              ? `${formatClockWithSeconds(active.atMs)}，${readout}`
              : "暂无采样"
          }
          onPointerMove={inspect}
          onPointerDown={inspect}
          onPointerLeave={() => setCursorTime(undefined)}
          onPointerCancel={() => setCursorTime(undefined)}
          onBlur={() => setCursorTime(undefined)}
          onKeyDown={navigate}
        >
          {ticks.map((tick) => (
            <span
              key={tick}
              className="my-rt-grid"
              data-label={`${tick}%`}
              style={{ bottom: `${tick}%` }}
            />
          ))}
          <div className="my-rt-time">
            {ticks.map((tick) => (
              <span key={tick} style={{ left: `${tick}%` }}>
                {tick === 100
                  ? "最新"
                  : formatClockLabel(start + (duration * tick) / 100)}
              </span>
            ))}
          </div>
          {!latest ? (
            <span className="my-rt-empty">暂无采样</span>
          ) : (
            <>
              {referenceThresholds.length > 0
                ? referenceThresholds.map(({ key, value }) => (
                    <span
                      key={key}
                      className="my-rt-rule"
                      data-alert="true"
                      data-series={key}
                      style={{ bottom: `${value}%` }}
                    >
                      {!compact && `${labels[key]} ${value}% 告警线`}
                    </span>
                  ))
                : !compact && (
                    <span
                      className="my-rt-rule"
                      data-series={primary.key}
                      style={{ bottom: `${primary.average}%` }}
                    >
                      均值 {formatCpu(primary.average)}
                    </span>
                  )}
              {lines.map(({ key, path, area }) => {
                const focused = primary.key === key;
                const shown = visible.some((line) => line.key === key);
                const dim =
                  highlight && !hidden.includes(highlight)
                    ? highlight !== key
                    : compact && !focused;
                return (
                  <div
                    key={key}
                    className="my-rt-line"
                    data-series={key}
                    data-primary={focused}
                    data-shown={shown}
                    data-dim={dim}
                  >
                    <svg
                      viewBox="0 0 1000 100"
                      preserveAspectRatio="none"
                      aria-hidden="true"
                    >
                      <defs>
                        <linearGradient
                          id={`${id}-${key}`}
                          x1="0"
                          y1="0"
                          x2="0"
                          y2="100"
                          gradientUnits="userSpaceOnUse"
                        >
                          <stop
                            stopColor="currentColor"
                            stopOpacity={compact ? 0.28 : 0.16}
                          />
                          <stop
                            offset="1"
                            stopColor="currentColor"
                            stopOpacity=".015"
                          />
                        </linearGradient>
                      </defs>
                      <path
                        d={area}
                        fill={`url(#${id}-${key})`}
                        opacity={focused ? 1 : 0}
                      />
                      <path
                        d={path}
                        stroke="currentColor"
                        strokeWidth={focused ? 2 : 1.4}
                        strokeDasharray={
                          !compact && key === "agent" ? "4 4" : undefined
                        }
                        fill="none"
                        vectorEffect="non-scaling-stroke"
                      />
                    </svg>
                    <i
                      style={{
                        left: `${((latest.atMs - start) / duration) * 100}%`,
                        bottom: `${latest[fields[key]]}%`,
                      }}
                    />
                  </div>
                );
              })}
            </>
          )}
          {presence.mounted && marker && (
            <div
              className="my-rt-cursor"
              style={{ left: `${markerX}%` }}
              data-state={presence.state}
            >
              {visible.map(({ key }) => (
                <i
                  key={key}
                  data-series={key}
                  style={{ bottom: `${marker[fields[key]]}%` }}
                />
              ))}
              {compact ? (
                <span
                  className="my-rt-stamp"
                  data-edge={
                    markerX < 15 ? "left" : markerX > 85 ? "right" : undefined
                  }
                >
                  {formatClockWithSeconds(marker.atMs)}
                </span>
              ) : (
                <div
                  className="my-tooltip my-rt-tip"
                  data-side="top"
                  data-state={presence.state}
                  data-left={markerX > 50}
                >
                  <b>{formatClockWithSeconds(marker.atMs)}</b>
                  {visible.map(({ key }) => (
                    <div key={key} data-series={key}>
                      <span>{labels[key]}</span>
                      {formatCpu(marker[fields[key]])}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
        {!compact && (
          <div className="my-rt-meta">
            {stats}
            <span>
              采样点 <b>{points.length}</b>
            </span>
            <span>每 {settings.sampleIntervalMs / 1000} 秒采样</span>
            <span>进程扫描 {scan}</span>
            <span>更新于 {formatClockWithSeconds(snapshot.capturedAtMs)}</span>
          </div>
        )}
      </section>
    </section>
  );
}
