import { StrictMode, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Button } from './Button.tsx';
import { Fader } from './Fader.tsx';
import { Knob } from './Knob.tsx';
import { Lcd } from './Lcd.tsx';
import { Led, type LedColor, type LedSize } from './Led.tsx';
import { NumericField } from './NumericField.tsx';
import { Switch } from './Switch.tsx';
import './ui.css';

type Theme = 'carbon' | 'lab';

const LED_COLORS: readonly LedColor[] = ['ok', 'warn', 'fault', 'accent'];
const LED_SIZES: readonly LedSize[] = [4, 6, 8];

/** 16px monoline icons: 1.5px stroke, square caps, mitred joins. */
function Icon({ children }: { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="square"
      strokeLinejoin="miter"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

const MoveIcon = () => (
  <Icon>
    <path d="M3 2.75 L3 12.5 L6 9.75 L8.25 14 L10 13.25 L7.75 9 L12 9 Z" />
  </Icon>
);

const CropIcon = () => (
  <Icon>
    <path d="M4.75 1.75 V11.25 H14.25 M1.75 4.75 H11.25 V14.25" />
  </Icon>
);

function Cell({ label, children }: { label: string; children: ReactNode }) {
  return (
    <figure className="gallery__cell">
      <div className="gallery__specimen">{children}</div>
      <figcaption className="caption">{label}</figcaption>
    </figure>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="gallery__group">
      <h2 className="gallery__title">{title}</h2>
      <div className="gallery__row">{children}</div>
    </section>
  );
}

/** Live controls wired to state, used by the keyboard and focus checks. */
function LiveControls({ theme }: { theme: Theme }) {
  const [count, setCount] = useState(0);
  const [latched, setLatched] = useState(false);
  const [offline, setOffline] = useState(false);
  return (
    <Group title="LIVE // KEYBOARD">
      <Cell label={`PRESSES ${String(count).padStart(3, '0')}`}>
        <Button data-testid={`live-button-${theme}`} onClick={() => setCount((n) => n + 1)}>
          Apply
        </Button>
      </Cell>
      <Cell label="TOGGLE">
        <Button
          data-testid={`live-toggle-${theme}`}
          latched={latched}
          onClick={() => setLatched((value) => !value)}
        >
          Snap
        </Button>
      </Cell>
      <Cell label="SWITCH">
        <Switch
          data-testid={`live-switch-${theme}`}
          label="OFFLINE"
          checked={offline}
          onCheckedChange={setOffline}
        />
      </Cell>
    </Group>
  );
}

/** A live value plus a count of `onCommit` calls (one per gesture), shown in the caption. */
function useLiveValue(initial: number) {
  const [value, setValue] = useState(initial);
  const [commits, setCommits] = useState(0);
  return {
    value,
    onChange: setValue,
    onCommit: (next: number) => {
      setValue(next);
      setCommits((n) => n + 1);
    },
    commits: `COMMITS ${String(commits).padStart(3, '0')}`,
  };
}

/** Static specimens of the value controls in each state. */
function ValueSpecimens() {
  return (
    <>
      <Group title="NUMERIC FIELD">
        <Cell label="IDLE">
          <NumericField label="OPACITY" value={100} min={0} max={100} unit="%" />
        </Cell>
        <Cell label="SIGNED">
          <NumericField
            label="EXPOSURE"
            value={1.5}
            min={-5}
            max={5}
            step={0.01}
            signed
            unit="EV"
          />
        </Cell>
        <Cell label="NEGATIVE">
          <NumericField label="OFFSET" value={-4} min={-100} max={100} signed unit="PX" />
        </Cell>
        <Cell label="DISABLED">
          <NumericField label="GAMMA" value={1} min={0.1} max={4} step={0.01} disabled />
        </Cell>
      </Group>

      <Group title="FADER">
        <Cell label="HORIZONTAL">
          <Fader label="OPACITY" value={64} min={0} max={100} defaultValue={100} unit="%" />
        </Cell>
        <Cell label="SIGNED">
          <Fader label="EXPOSURE" value={-1.25} min={-5} max={5} step={0.01} signed unit="EV" />
        </Cell>
        <Cell label="DISABLED">
          <Fader label="FLOW" value={30} min={0} max={100} unit="%" disabled />
        </Cell>
        <Cell label="VERTICAL">
          <Fader
            label="SIZE"
            orientation="vertical"
            length={80}
            value={40}
            min={0}
            max={100}
            unit="PX"
          />
        </Cell>
      </Group>

      <Group title="KNOB">
        <Cell label="28PX">
          <Knob label="HUE" value={45} min={-180} max={180} signed cyclic unit="°" />
        </Cell>
        <Cell label="28PX + KNURL">
          <Knob label="ANGLE" value={-90} min={-180} max={180} signed knurl unit="°" />
        </Cell>
        <Cell label="20PX">
          <Knob label="ROT" size="compact" value={0} min={-180} max={180} signed unit="°" />
        </Cell>
        <Cell label="DISABLED">
          <Knob label="HUE" value={120} min={-180} max={180} signed cyclic unit="°" disabled />
        </Cell>
      </Group>
    </>
  );
}

/** Live value controls wired to state, used by the drag, wheel and keyboard checks. */
function LiveValues({ theme }: { theme: Theme }) {
  const field = useLiveValue(50);
  const hue = useLiveValue(0);
  const angle = useLiveValue(0);
  const opacity = useLiveValue(50);
  const size = useLiveValue(20);
  return (
    <Group title="LIVE // VALUES">
      <Cell label={field.commits}>
        <NumericField
          data-testid={`live-field-${theme}`}
          label="OPACITY"
          value={field.value}
          min={0}
          max={100}
          unit="%"
          onChange={field.onChange}
          onCommit={field.onCommit}
        />
      </Cell>
      <Cell label={opacity.commits}>
        <Fader
          data-testid={`live-fader-${theme}`}
          label="FLOW"
          value={opacity.value}
          min={0}
          max={100}
          defaultValue={100}
          unit="%"
          onChange={opacity.onChange}
          onCommit={opacity.onCommit}
        />
      </Cell>
      <Cell label={size.commits}>
        <Fader
          data-testid={`live-vfader-${theme}`}
          label="SIZE"
          orientation="vertical"
          length={80}
          value={size.value}
          min={0}
          max={100}
          unit="PX"
          onChange={size.onChange}
          onCommit={size.onCommit}
        />
      </Cell>
      <Cell label={hue.commits}>
        <Knob
          data-testid={`live-knob-${theme}`}
          label="HUE"
          value={hue.value}
          min={-180}
          max={180}
          defaultValue={0}
          signed
          cyclic
          unit="°"
          onChange={hue.onChange}
          onCommit={hue.onCommit}
        />
      </Cell>
      <Cell label={angle.commits}>
        <Knob
          data-testid={`live-knob-compact-${theme}`}
          label="ANGLE"
          size="compact"
          knurl
          value={angle.value}
          min={-90}
          max={90}
          signed
          unit="°"
          onChange={angle.onChange}
          onCommit={angle.onCommit}
        />
      </Cell>
    </Group>
  );
}

function ThemePanel({ theme }: { theme: Theme }) {
  return (
    <section
      className="gallery__theme grain"
      data-theme={theme}
      data-testid={`gallery-${theme}`}
      aria-label={`${theme} theme`}
    >
      <header className="gallery__header">
        <span className="gallery__title">PRIMITIVES // {theme.toUpperCase()}</span>
        <Led on color="ok" size={8} label="Gallery ready" />
      </header>

      <Group title="BUTTON">
        <Cell label="IDLE">
          <Button>Apply</Button>
        </Cell>
        <Cell label="HOVER">
          <Button data-hover="">Apply</Button>
        </Cell>
        <Cell label="PRESSED">
          <Button pressed data-testid={`button-pressed-${theme}`}>
            Apply
          </Button>
        </Cell>
        <Cell label="LATCHED">
          <Button latched>Snap</Button>
        </Cell>
        <Cell label="DISABLED">
          <Button disabled>Apply</Button>
        </Cell>
      </Group>

      <Group title="BUTTON // PRIMARY">
        <Cell label="IDLE">
          <Button variant="primary">Export</Button>
        </Cell>
        <Cell label="HOVER">
          <Button variant="primary" data-hover="">
            Export
          </Button>
        </Cell>
        <Cell label="PRESSED">
          <Button variant="primary" pressed>
            Export
          </Button>
        </Cell>
        <Cell label="DISABLED">
          <Button variant="primary" disabled>
            Export
          </Button>
        </Cell>
      </Group>

      <Group title="BUTTON // DESTRUCTIVE">
        <Cell label="IDLE">
          <Button variant="destructive">Delete</Button>
        </Cell>
        <Cell label="HOVER">
          <Button variant="destructive" data-hover="">
            Delete
          </Button>
        </Cell>
        <Cell label="PRESSED">
          <Button variant="destructive" pressed>
            Delete
          </Button>
        </Cell>
        <Cell label="DISABLED">
          <Button variant="destructive" disabled>
            Delete
          </Button>
        </Cell>
      </Group>

      <Group title="BUTTON // TOOL">
        <Cell label="IDLE">
          <Button variant="icon" aria-label="Move" title="MOVE (V)">
            <MoveIcon />
          </Button>
        </Cell>
        <Cell label="HOVER">
          <Button variant="icon" aria-label="Move" title="MOVE (V)" data-hover="">
            <MoveIcon />
          </Button>
        </Cell>
        <Cell label="PRESSED">
          <Button variant="icon" aria-label="Move" title="MOVE (V)" pressed>
            <MoveIcon />
          </Button>
        </Cell>
        <Cell label="LATCHED">
          <Button variant="icon" aria-label="Crop" title="CROP (C)" latched>
            <CropIcon />
          </Button>
        </Cell>
        <Cell label="DISABLED">
          <Button variant="icon" aria-label="Crop" title="CROP (C)" disabled>
            <CropIcon />
          </Button>
        </Cell>
      </Group>

      <Group title="SWITCH">
        <Cell label="OFF">
          <Switch label="OFFLINE" checked={false} />
        </Cell>
        <Cell label="ON">
          <Switch label="OFFLINE" checked />
        </Cell>
        <Cell label="DISABLED OFF">
          <Switch label="OFFLINE" checked={false} disabled />
        </Cell>
        <Cell label="DISABLED ON">
          <Switch label="OFFLINE" checked disabled />
        </Cell>
      </Group>

      <Group title="LED">
        <Cell label="OFF">
          <span className="gallery__leds">
            {LED_SIZES.map((size) => (
              <Led key={size} size={size} />
            ))}
          </span>
        </Cell>
        {LED_COLORS.map((color) => (
          <Cell key={color} label={color.toUpperCase()}>
            <span className="gallery__leds">
              {LED_SIZES.map((size) => (
                <Led key={size} on color={color} size={size} />
              ))}
            </span>
          </Cell>
        ))}
        <Cell label="BLINK">
          <span className="gallery__leds" data-testid={`led-blink-${theme}`}>
            <Led on blink color="warn" />
            <span className="gallery__led-caption">SAVING</span>
          </span>
        </Cell>
      </Group>

      <Group title="LCD">
        <Cell label="S">
          <Lcd size="s" caption="X" value="1024" unit="PX" />
        </Cell>
        <Cell label="M + GHOST">
          <Lcd
            size="m"
            caption="ZOOM"
            value="100.0"
            ghost="888.8"
            unit="%"
            data-testid={`lcd-${theme}`}
          />
        </Cell>
        <Cell label="L">
          <Lcd size="l" caption="VRAM" value="06.2" ghost="88.8" unit="GB" />
        </Cell>
      </Group>

      <LiveControls theme={theme} />

      <ValueSpecimens />
      <LiveValues theme={theme} />
    </section>
  );
}

/** Dev-only page (gallery.html): every primitive in every state, both themes side by side. */
export function Gallery() {
  return (
    <div className="gallery">
      <ThemePanel theme="carbon" />
      <ThemePanel theme="lab" />
    </div>
  );
}

export function mountGallery(container: HTMLElement) {
  createRoot(container).render(
    <StrictMode>
      <Gallery />
    </StrictMode>,
  );
}
