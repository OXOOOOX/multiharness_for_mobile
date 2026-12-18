declare module 'orca' {
  export type OrcaElement = { readonly $$typeof: symbol };
  export type OrcaNode =
    | OrcaElement
    | string
    | number
    | boolean
    | null
    | undefined
    | readonly OrcaNode[];
  export type OrcaComponent<P> = (props: P) => OrcaNode;
  export type ReadonlyAtom<T> = { readonly __orcaAtom: T };
  export type Atom<T> = ReadonlyAtom<T> & { readonly __orcaWritable: true };
  export type Disposable = { dispose(): void };
  export type JsonValue =
    | string
    | number
    | boolean
    | null
    | JsonValue[]
    | { [key: string]: JsonValue };

  export type Tone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger';
  export type Gap = 'none' | 'xs' | 'sm' | 'md' | 'lg';
  export type Align = 'start' | 'center' | 'end' | 'stretch';
  export type Size = 'xs' | 'sm' | 'md';
  export type Variant = 'solid' | 'outline' | 'ghost';
  export type IconName = string;
  export type Press = () => unknown;

  export function h(type: unknown, props: object | null, ...children: OrcaNode[]): OrcaElement;
  export function atom<T>(initial: T): Atom<T>;
  export function atom<T>(key: string, initial: T, options?: { persist?: 'memory' | 'plugin' | 'workspace' | 'storage' }): Atom<T>;
  export function read<T>(a: ReadonlyAtom<T>): T;
  export function set<T>(a: Atom<T>, value: T): void;
  export function on(event: string, handler: (payload: unknown) => void): Disposable;

  export type PanelContext = {
    subscriptions: Disposable[];
    signal: AbortSignal;
    visible: ReadonlyAtom<boolean>;
    panel: { id: string };
  };

  export const shell: {
    openExternal(url: string): Promise<{ opened: boolean; reason?: 'cancelled' | 'consent-unavailable' }>;
  };

  export const plugin: {
    request(name: string, input?: JsonValue, options?: { signal?: AbortSignal; timeoutMs?: number }): Promise<JsonValue>;
    on(event: string, handler: (payload: JsonValue) => void): Disposable;
  };

  export const Stack: OrcaComponent<{ gap?: Gap; align?: Align; children?: OrcaNode }>;
  export const Row: OrcaComponent<{ gap?: Gap; align?: Align; justify?: 'start' | 'center' | 'end' | 'between'; wrap?: boolean; children?: OrcaNode }>;
  export const Text: OrcaComponent<{ tone?: Tone; muted?: boolean; size?: Size; weight?: 'regular' | 'medium' | 'semibold'; truncate?: boolean; children?: OrcaNode }>;
  export const Heading: OrcaComponent<{ level?: 1 | 2 | 3; children?: OrcaNode }>;
  export const Button: OrcaComponent<{ variant?: Variant; tone?: Tone; size?: Size; icon?: IconName; tooltip?: string; disabled?: boolean; onPress?: Press; children?: OrcaNode }>;
  export const Badge: OrcaComponent<{ tone?: Tone; children?: OrcaNode }>;
  export const Card: OrcaComponent<{ title?: string; description?: string; children?: OrcaNode }>;
  export const Input: OrcaComponent<{ label: string; labelHidden?: boolean; value?: string; defaultValue?: string; placeholder?: string; type?: 'text' | 'search' | 'password'; maxLength?: number; invalid?: boolean; disabled?: boolean; onChange?: (value: string) => void; onSubmit?: (value: string) => void }>;
  export const Textarea: OrcaComponent<{ label: string; labelHidden?: boolean; value?: string; defaultValue?: string; placeholder?: string; rows?: number; maxLength?: number; invalid?: boolean; disabled?: boolean; onChange?: (value: string) => void; onSubmit?: (value: string) => void }>;
  export const Separator: OrcaComponent<{ orientation?: 'horizontal' | 'vertical' }>;
  export const Callout: OrcaComponent<{ tone?: Tone; title?: string; icon?: IconName; children?: OrcaNode }>;
  export const KeyValue: OrcaComponent<{ label?: string; items: readonly { label: string; value: string | number | boolean | null; tone?: Tone; code?: boolean }[] }>;
  export const EmptyState: OrcaComponent<{ title: string; description?: string; icon?: IconName; children?: OrcaNode }>;
}

declare module 'orca/worker' {
  import type { Disposable, JsonValue } from 'orca';

  export type OrcaWorkerApi = {
    readonly api: { readonly major: number; readonly minor: number };
    readonly grantedCapabilities: readonly string[];
    readonly host: {
      call(method: string, params?: unknown, options?: { signal?: AbortSignal }): Promise<unknown>;
      has(method: string): boolean;
    };
    readonly events: {
      on(event: string, handler: (payload: unknown) => void | Promise<void>): Disposable;
    };
    readonly panels: {
      handle(
        name: string,
        handler: (input: JsonValue | undefined, context: { panel: { id: string }; signal: AbortSignal }) => unknown,
      ): Disposable;
      post(event: string, payload?: JsonValue, options?: { panel?: string }): void;
    };
    log(message: string): void;
  };
}
