import {
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from 'react';
import { useStore } from 'zustand';
import { buildCurveLut, MAX_CURVE_POINTS } from '../../../core/adjustments/curves';
import type { CurvePoint, CurvesParams } from '../../../core/adjustments/types';
import type { LayerId } from '../../../core/document/types';
import {
  adjustmentPreviewStore,
  previewAdjustmentParams,
  setAdjustmentParams,
} from '../../../state/actions/adjustments';
import { clamp } from '../../ui/NumericField';
import { NumericField } from '../../ui/NumericField';

type Channel = keyof CurvesParams;

const CHANNELS: readonly { key: Channel; short: string; label: string }[] = [
  { key: 'rgb', short: 'RGB', label: 'RGB master' },
  { key: 'r', short: 'R', label: 'Red channel' },
  { key: 'g', short: 'G', label: 'Green channel' },
  { key: 'b', short: 'B', label: 'Blue channel' },
];

const GRAPH_SIZE = 255;
const QUARTERS = [63.75, 127.5, 191.25];
/** Hit radius in screen px; converted into graph coordinates because the viewBox is 255 units. */
const HIT_RADIUS_PX = 8;

interface CurveDrag {
  pointerId: number;
  channel: Channel;
  baseParams: CurvesParams;
  points: CurvePoint[];
  index: number;
  changed: boolean;
}

function copyPoints(points: readonly CurvePoint[]): CurvePoint[] {
  return points.map((point) => ({ ...point }));
}

function withChannel(
  params: CurvesParams,
  channel: Channel,
  points: readonly CurvePoint[],
): CurvesParams {
  return { ...params, [channel]: copyPoints(points) };
}

function samePoint(a: CurvePoint, b: CurvePoint): boolean {
  return a.x === b.x && a.y === b.y;
}

function pointFromPointer(event: {
  clientX: number;
  clientY: number;
  currentTarget: SVGSVGElement;
}): CurvePoint {
  const rect = event.currentTarget.getBoundingClientRect();
  const width = event.currentTarget.clientWidth;
  const height = event.currentTarget.clientHeight;
  const left = rect.left + event.currentTarget.clientLeft;
  const top = rect.top + event.currentTarget.clientTop;
  const x = width <= 0 ? 0 : ((event.clientX - left) / width) * GRAPH_SIZE;
  const y = height <= 0 ? 0 : (1 - (event.clientY - top) / height) * GRAPH_SIZE;
  return {
    x: clamp(Math.round(x), 0, GRAPH_SIZE),
    y: clamp(Math.round(y), 0, GRAPH_SIZE),
  };
}

function hitPoint(
  points: readonly CurvePoint[],
  position: CurvePoint,
  element: SVGSVGElement,
): number {
  const width = Math.max(1, element.clientWidth);
  const radius = (HIT_RADIUS_PX * GRAPH_SIZE) / width;
  let best = -1;
  let bestDistance = radius;
  for (let index = 0; index < points.length; index++) {
    const point = points[index]!;
    const distance = Math.hypot(point.x - position.x, point.y - position.y);
    if (distance <= bestDistance) {
      best = index;
      bestDistance = distance;
    }
  }
  return best;
}

function interiorXRange(points: readonly CurvePoint[], index: number): [number, number] {
  const previous = points[index - 1];
  const next = points[index + 1];
  if (!previous || !next) {
    const x = points[index]?.x ?? 0;
    return [x, x];
  }
  // Integer coordinates must stay strictly inside the neighbouring x values.
  return [Math.floor(previous.x) + 1, Math.ceil(next.x) - 1];
}

function constrainedPoint(
  points: readonly CurvePoint[],
  index: number,
  x: number,
  y: number,
): CurvePoint | null {
  const point = points[index];
  if (!point) return null;
  const endpoint = index === 0 || index === points.length - 1;
  let nextX = endpoint ? point.x : clamp(Math.round(x), 1, GRAPH_SIZE - 1);
  if (!endpoint) {
    const [minX, maxX] = interiorXRange(points, index);
    nextX = minX <= maxX ? clamp(nextX, minX, maxX) : point.x;
  }
  const nextY = clamp(Math.round(y), 0, GRAPH_SIZE);
  const next = { x: nextX, y: nextY };
  return samePoint(point, next) ? null : next;
}

function movePoint(
  points: readonly CurvePoint[],
  index: number,
  x: number,
  y: number,
): CurvePoint[] | null {
  const next = constrainedPoint(points, index, x, y);
  if (!next) return null;
  const result = copyPoints(points);
  result[index] = next;
  return result;
}

function curvePath(points: readonly CurvePoint[]): string {
  try {
    const lut = buildCurveLut(points);
    let path = `M 0 ${GRAPH_SIZE - lut[0]!}`;
    for (let x = 1; x < lut.length; x++) {
      path += ` L ${x} ${GRAPH_SIZE - lut[x]!}`;
    }
    return path;
  } catch {
    // Project validation rejects malformed curves before they reach the panel. Never let a
    // malformed in-memory object take the whole workspace down with it.
    return '';
  }
}

export interface CurvesControlsProps {
  layerId: LayerId;
  params: CurvesParams;
  disabled: boolean;
}

/**
 * Curves editor. Points use integer input/output coordinates; interior points are clamped
 * strictly between their neighbours, endpoints move vertically only, and double-clicking a
 * non-endpoint deletes it (the deletion rule is also printed under the graph). Pointer and
 * keyboard edits preview live through the adjustment action and commit once per gesture.
 */
export function CurvesControls({
  layerId,
  params: committedParams,
  disabled,
}: CurvesControlsProps) {
  const livePreview = useStore(adjustmentPreviewStore, (state) => state.preview);
  const params =
    livePreview?.layerId === layerId && livePreview.type === 'curves'
      ? livePreview.params
      : committedParams;
  const [channel, setChannel] = useState<Channel>('rgb');
  const [selection, setSelection] = useState<Record<Channel, number>>({
    rgb: 0,
    r: 0,
    g: 0,
    b: 0,
  });
  const [refusals, setRefusals] = useState(0);
  const drag = useRef<CurveDrag | null>(null);

  const points = params[channel];
  const selectedIndex = clamp(selection[channel] ?? 0, 0, Math.max(0, points.length - 1));
  const selectedPoint = points[selectedIndex] ?? points[0];
  const path = useMemo(() => curvePath(points), [points]);

  const selectPoint = (index: number) => {
    setSelection((current) => ({ ...current, [channel]: index }));
  };

  const previewPoints = (
    base: CurvesParams,
    targetChannel: Channel,
    nextPoints: readonly CurvePoint[],
  ) => {
    previewAdjustmentParams(layerId, withChannel(base, targetChannel, nextPoints));
  };

  const commitPoints = (
    base: CurvesParams,
    targetChannel: Channel,
    nextPoints: readonly CurvePoint[],
  ) => {
    setAdjustmentParams(layerId, withChannel(base, targetChannel, nextPoints));
  };

  const refuse = () => setRefusals((count) => count + 1);

  const onPointerDown = (event: PointerEvent<SVGSVGElement>) => {
    if (disabled || event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    const position = pointFromPointer(event);
    let index = hitPoint(points, position, event.currentTarget);
    const nextPoints = copyPoints(points);
    let changed = false;

    if (index < 0) {
      if (points.length >= MAX_CURVE_POINTS || points.some((point) => point.x === position.x)) {
        refuse();
        return;
      }
      index = nextPoints.findIndex((point) => point.x > position.x);
      if (index < 0) index = nextPoints.length;
      nextPoints.splice(index, 0, position);
      changed = true;
      previewPoints(params, channel, nextPoints);
    }

    selectPoint(index);
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = {
      pointerId: event.pointerId,
      channel,
      baseParams: params,
      points: nextPoints,
      index,
      changed,
    };
  };

  const onPointerMove = (event: PointerEvent<SVGSVGElement>) => {
    const state = drag.current;
    if (!state || event.pointerId !== state.pointerId) return;
    const position = pointFromPointer(event);
    const moved = movePoint(state.points, state.index, position.x, position.y);
    if (!moved) return;
    state.points = moved;
    state.changed = true;
    previewPoints(state.baseParams, state.channel, moved);
  };

  const endDrag = (event: PointerEvent<SVGSVGElement>) => {
    const state = drag.current;
    if (!state || event.pointerId !== state.pointerId) return;
    drag.current = null;
    if (state.changed) commitPoints(state.baseParams, state.channel, state.points);
  };

  const deletePoint = (index: number) => {
    if (disabled || points.length <= 2 || index <= 0 || index >= points.length - 1) return;
    const nextPoints = copyPoints(points);
    nextPoints.splice(index, 1);
    setSelection((current) => ({
      ...current,
      [channel]: Math.max(0, Math.min(index - 1, nextPoints.length - 1)),
    }));
    setAdjustmentParams(layerId, withChannel(params, channel, nextPoints));
  };

  const onDoubleClick = (event: MouseEvent<SVGSVGElement>) => {
    if (disabled) return;
    const position = pointFromPointer(event);
    const index = hitPoint(points, position, event.currentTarget);
    if (index > 0) deletePoint(index);
  };

  const coordinateChange = (coordinate: 'x' | 'y', value: number, commit: boolean) => {
    if (!selectedPoint) return;
    const x = coordinate === 'x' ? value : selectedPoint.x;
    const y = coordinate === 'y' ? value : selectedPoint.y;
    const moved = movePoint(points, selectedIndex, x, y);
    if (commit) {
      // During a scrub the live props already carry the final pointer position, so the release
      // value can be a no-op relative to them. Committing the live params still closes the
      // render-only preview; `setAdjustmentParams` itself suppresses a value-identical undo step.
      commitPoints(params, channel, moved ?? params[channel]);
      return;
    }
    if (moved) previewPoints(params, channel, moved);
  };

  const onGraphKeyDown = (event: KeyboardEvent<SVGSVGElement>) => {
    if (disabled || !selectedPoint) return;
    if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      deletePoint(selectedIndex);
      return;
    }
    const step = event.shiftKey ? 10 : 1;
    let dx = 0;
    let dy = 0;
    if (event.key === 'ArrowLeft') dx = -step;
    else if (event.key === 'ArrowRight') dx = step;
    else if (event.key === 'ArrowUp') dy = step;
    else if (event.key === 'ArrowDown') dy = -step;
    else return;
    event.preventDefault();
    const moved = movePoint(points, selectedIndex, selectedPoint.x + dx, selectedPoint.y + dy);
    if (!moved) return;
    previewPoints(params, channel, moved);
    commitPoints(params, channel, moved);
  };

  const endpoint = selectedIndex === 0 || selectedIndex === points.length - 1;
  const [minInput, maxInput] = endpoint
    ? [selectedPoint?.x ?? 0, selectedPoint?.x ?? 0]
    : interiorXRange(points, selectedIndex);
  const inputEditable = !endpoint && minInput <= maxInput;

  return (
    <div className="properties-panel__section curves-controls" data-testid="curves-controls">
      <div className="properties-panel__section-title">CURVES</div>
      <div className="adjustment-channels" role="group" aria-label="Curves channel">
        {CHANNELS.map((choice) => (
          <button
            key={choice.key}
            type="button"
            className="adjustment-channel"
            aria-label={choice.label}
            aria-pressed={choice.key === channel}
            disabled={disabled}
            onClick={() => setChannel(choice.key)}
          >
            {choice.short}
          </button>
        ))}
      </div>
      <div className="curves-controls__graph-frame">
        <svg
          className="curves-controls__graph"
          data-testid="curves-graph"
          data-point-count={points.length}
          data-refusals={refusals}
          viewBox={`0 0 ${GRAPH_SIZE} ${GRAPH_SIZE}`}
          role="application"
          aria-label={`Curves graph, ${points.length} of ${MAX_CURVE_POINTS} points`}
          tabIndex={disabled ? -1 : 0}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onLostPointerCapture={endDrag}
          onDoubleClick={onDoubleClick}
          onKeyDown={onGraphKeyDown}
        >
          {QUARTERS.map((position) => (
            <line
              key={`v${position}`}
              className="curves-controls__grid"
              x1={position}
              y1={0}
              x2={position}
              y2={GRAPH_SIZE}
            />
          ))}
          {QUARTERS.map((position) => (
            <line
              key={`h${position}`}
              className="curves-controls__grid"
              x1={0}
              y1={position}
              x2={GRAPH_SIZE}
              y2={position}
            />
          ))}
          {path ? <path className="curves-controls__curve" d={path} /> : null}
          {points.map((point, index) => (
            <circle
              key={`${index}:${point.x}:${point.y}`}
              className="curves-controls__point"
              data-selected={index === selectedIndex ? '' : undefined}
              cx={point.x}
              cy={GRAPH_SIZE - point.y}
              r={index === selectedIndex ? 5 : 4}
            />
          ))}
        </svg>
      </div>
      <div className="curves-controls__readouts">
        <NumericField
          data-testid="curves-point-input"
          label="INPUT"
          value={selectedPoint?.x ?? 0}
          min={inputEditable ? minInput : (selectedPoint?.x ?? 0)}
          max={inputEditable ? maxInput : (selectedPoint?.x ?? 0)}
          step={1}
          width={56}
          commitUnchanged
          disabled={disabled || !inputEditable}
          onChange={(value) => coordinateChange('x', value, false)}
          onCommit={(value) => coordinateChange('x', value, true)}
        />
        <NumericField
          data-testid="curves-point-output"
          label="OUTPUT"
          value={selectedPoint?.y ?? 0}
          min={0}
          max={255}
          step={1}
          width={56}
          commitUnchanged
          disabled={disabled}
          onChange={(value) => coordinateChange('y', value, false)}
          onCommit={(value) => coordinateChange('y', value, true)}
        />
        <span className="curves-controls__count" data-testid="curves-point-count">
          {`${String(points.length).padStart(2, '0')}/${MAX_CURVE_POINTS}`}
        </span>
      </div>
      <div className="curves-controls__hint">DOUBLE-CLICK POINT DELETES</div>
    </div>
  );
}
