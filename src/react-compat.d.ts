import * as _preact from "preact";
import * as _compat from "preact/compat";

export = React;
export as namespace React;

/** Strip Preact's SignalLike<T> union from React-typed attribute interfaces so className/style/etc. match clsx/cva/shadcn. */
type Unsignal<T> = [T] extends [_preact.SignalLike<infer U>] ? U : Exclude<T, _preact.SignalLike<unknown>>;

type PlainAttrs<T> = {
  [K in keyof T]: Unsignal<T[K]>;
};

type RoleFor<T> = T extends HTMLHeadingElement
  ? "doc-subtitle" | "heading" | "none" | "presentation" | "tab"
  : _preact.AriaRole;

declare namespace React {
  export import JSX = _preact.JSX;

  export import CreateHandle = _compat.CreateHandle;
  export import EffectCallback = _compat.EffectCallback;
  export import Inputs = _compat.Inputs;
  export import Reducer = _compat.Reducer;
  export import Dispatch = _compat.Dispatch;
  export import SetStateAction = _compat.SetStateAction;
  export import useCallback = _compat.useCallback;
  export import useContext = _compat.useContext;
  export import useDebugValue = _compat.useDebugValue;
  export import useEffect = _compat.useEffect;
  export import useImperativeHandle = _compat.useImperativeHandle;
  export import useId = _compat.useId;
  export import useLayoutEffect = _compat.useLayoutEffect;
  export import useMemo = _compat.useMemo;
  export import useReducer = _compat.useReducer;
  export import useRef = _compat.useRef;
  export import useState = _compat.useState;
  export import useInsertionEffect = _compat.useInsertionEffect;
  export import useTransition = _compat.useTransition;
  export import useDeferredValue = _compat.useDeferredValue;
  export import useSyncExternalStore = _compat.useSyncExternalStore;
  export import useEffectEvent = _compat.useEffectEvent;
  export import use = _compat.use;

  export import Context = _compat.Context;
  export import ContextType = _compat.ContextType;
  export import RefObject = _compat.RefObject;
  export import Component = _compat.Component;
  export import PureComponent = _compat.PureComponent;
  export import FunctionComponent = _compat.FunctionComponent;
  export import ComponentType = _compat.ComponentType;
  export import ComponentClass = _compat.ComponentClass;
  export import FC = _compat.FC;
  export import createContext = _compat.createContext;
  export import Ref = _compat.Ref;
  export import createRef = _compat.createRef;
  export import Fragment = _compat.Fragment;
  export import createElement = _compat.createElement;
  export import cloneElement = _compat.cloneElement;
  export import ReactElement = _compat.ReactElement;
  export import Consumer = _compat.Consumer;
  export import ErrorInfo = _compat.ErrorInfo;
  export import Key = _compat.Key;
  export import Suspense = _compat.Suspense;
  export import lazy = _compat.lazy;
  export import StrictMode = _compat.StrictMode;
  export import version = _compat.version;
  export import startTransition = _compat.startTransition;
  export import DependencyList = _compat.DependencyList;
  export import ReactPortal = _compat.ReactPortal;
  export import NamedExoticComponent = _compat.NamedExoticComponent;
  export import AriaRole = _compat.AriaRole;
  export import AriaAttributes = _compat.AriaAttributes;
  export import DetailedHTMLProps = _compat.DetailedHTMLProps;
  export import CSSProperties = _compat.CSSProperties;
  export import HTMLAttributeReferrerPolicy = _compat.HTMLAttributeReferrerPolicy;
  export import HTMLAttributeAnchorTarget = _compat.HTMLAttributeAnchorTarget;
  export type HTMLInputTypeAttribute = _compat.HTMLInputTypeAttribute | (string & {});
  export import HTMLAttributeCrossOrigin = _compat.HTMLAttributeCrossOrigin;

  export type RefCallback<T> = { bivarianceHack(instance: T | null): void | (() => void) }["bivarianceHack"];
  export type LegacyRef<T> = Ref<T> | string;
  export type JSXElementConstructor<P> = ((props: P) => ReactNode) | (new (props: P) => Component<P, unknown>);
  export type ExoticComponent<P = object> = {
    (props: P): ReactNode;
    readonly $$typeof: symbol;
  };
  export type Provider<T> = _preact.Context<T>["Provider"];

  export import createPortal = _compat.createPortal;
  export import render = _compat.render;
  export import hydrate = _compat.hydrate;
  export import unmountComponentAtNode = _compat.unmountComponentAtNode;
  export import createFactory = _compat.createFactory;
  export import isValidElement = _compat.isValidElement;
  export import isElement = _compat.isElement;
  export import isFragment = _compat.isFragment;
  export import isMemo = _compat.isMemo;
  export import findDOMNode = _compat.findDOMNode;
  export import MemoExoticComponent = _compat.MemoExoticComponent;
  export import memo = _compat.memo;
  export import RefAttributes = _compat.RefAttributes;
  export import ForwardRefRenderFunction = _compat.ForwardRefRenderFunction;
  export import ForwardRefExoticComponent = _compat.ForwardRefExoticComponent;
  export import forwardRef = _compat.forwardRef;
  export import PropsWithoutRef = _compat.PropsWithoutRef;
  export import ForwardedRef = _compat.ForwardedRef;
  export import ElementType = _compat.ElementType;
  export import ElementRef = _compat.ElementRef;
  export type ComponentRef<T extends ElementType> = ElementRef<T>;
  export import flushSync = _compat.flushSync;
  export import unstable_batchedUpdates = _compat.unstable_batchedUpdates;
  export import PropsWithChildren = _compat.PropsWithChildren;
  export import Children = _compat.Children;
  export import unstable_ImmediatePriority = _compat.unstable_ImmediatePriority;
  export import unstable_UserBlockingPriority = _compat.unstable_UserBlockingPriority;
  export import unstable_NormalPriority = _compat.unstable_NormalPriority;
  export import unstable_LowPriority = _compat.unstable_LowPriority;
  export import unstable_IdlePriority = _compat.unstable_IdlePriority;
  export import unstable_runWithPriority = _compat.unstable_runWithPriority;
  export import unstable_now = _compat.unstable_now;

  export interface MutableRefObject<T> {
    current: T;
  }

  /** React-compatible ReactNode (accepts arrays, fragments, strings, numbers, booleans, null, undefined). */
  export type ReactNode = _preact.ComponentChildren;

  /** Bivariant React event handler matching @types/react's method-syntax variance. */
  export type EventHandler<E> = { bivarianceHack(event: E): void }["bivarianceHack"];

  export import TargetedEvent = _compat.TargetedEvent;
  export import SyntheticEvent = _compat.SyntheticEvent;
  export import FormEvent = _compat.FormEvent;
  export import InvalidEvent = _compat.InvalidEvent;
  export import ToggleEvent = _compat.ToggleEvent;
  export import ClipboardEvent = _compat.ClipboardEvent;
  export import CompositionEvent = _compat.CompositionEvent;
  export import DragEvent = _compat.DragEvent;
  export import PointerEvent = _compat.PointerEvent;
  export import FocusEvent = _compat.FocusEvent;
  export import KeyboardEvent = _compat.KeyboardEvent;
  export import MouseEvent = _compat.MouseEvent;
  export import TouchEvent = _compat.TouchEvent;
  export import UIEvent = _compat.UIEvent;
  export import WheelEvent = _compat.WheelEvent;
  export import AnimationEvent = _compat.AnimationEvent;
  export import TransitionEvent = _compat.TransitionEvent;

  /** React ChangeEvent narrows target to EventTarget & T so e.target.value / e.target.checked work under strict mode. */
  export type ChangeEvent<T = Element> = Omit<Event, "currentTarget" | "target"> & {
    readonly currentTarget: EventTarget & T;
    readonly target: EventTarget & T;
  };
  export type ChangeEventHandler<T = Element> = EventHandler<ChangeEvent<T>>;
  export type ReactEventHandler<T = Element> = EventHandler<SyntheticEvent<T>>;
  export import ClipboardEventHandler = _compat.ClipboardEventHandler;
  export import CompositionEventHandler = _compat.CompositionEventHandler;
  export import DragEventHandler = _compat.DragEventHandler;
  export import PointerEventHandler = _compat.PointerEventHandler;
  export import FocusEventHandler = _compat.FocusEventHandler;
  export import FormEventHandler = _compat.FormEventHandler;
  export import InputEventHandler = _compat.InputEventHandler;
  export import InvalidEventHandler = _compat.InvalidEventHandler;
  export import KeyboardEventHandler = _compat.KeyboardEventHandler;
  export import MouseEventHandler = _compat.MouseEventHandler;
  export import SubmitEventHandler = _compat.SubmitEventHandler;
  export import ToggleEventHandler = _compat.ToggleEventHandler;
  export import TouchEventHandler = _compat.TouchEventHandler;
  export import UIEventHandler = _compat.UIEventHandler;
  export import WheelEventHandler = _compat.WheelEventHandler;
  export import AnimationEventHandler = _compat.AnimationEventHandler;
  export import TransitionEventHandler = _compat.TransitionEventHandler;

  export interface HTMLAttributes<T extends EventTarget = HTMLElement>
    extends Omit<PlainAttrs<_preact.HTMLAttributes<T>>, "role" | "onChange"> {
    role?: RoleFor<T> | undefined;
    onChange?: ChangeEventHandler<T> | undefined;
  }

  export interface AllHTMLAttributes<T extends EventTarget = HTMLElement>
    extends Omit<PlainAttrs<_preact.AllHTMLAttributes<T>>, "role" | "onChange"> {
    role?: RoleFor<T> | undefined;
    onChange?: ChangeEventHandler<T> | undefined;
  }

  export interface HTMLProps<T extends EventTarget = HTMLElement>
    extends Omit<AllHTMLAttributes<T>, "key" | "ref">,
      _preact.ClassAttributes<T> {}

  export interface HeadingHTMLAttributes<T extends EventTarget = HTMLHeadingElement>
    extends Omit<PlainAttrs<_preact.HeadingHTMLAttributes<T>>, "onChange"> {
    onChange?: ChangeEventHandler<T> | undefined;
  }

  export interface AnchorHTMLAttributes<T extends EventTarget = HTMLAnchorElement>
    extends Omit<PlainAttrs<_preact.LooseAnchorHTMLAttributes<T>>, "onChange"> {
    onChange?: ChangeEventHandler<T> | undefined;
  }

  export interface AreaHTMLAttributes<T extends EventTarget = HTMLAreaElement>
    extends PlainAttrs<_preact.LooseAreaHTMLAttributes<T>> {}

  export interface AudioHTMLAttributes<T extends EventTarget = HTMLAudioElement>
    extends PlainAttrs<_preact.AudioHTMLAttributes<T>> {}

  export interface BaseHTMLAttributes<T extends EventTarget = HTMLBaseElement>
    extends PlainAttrs<_preact.BaseHTMLAttributes<T>> {}

  export interface BlockquoteHTMLAttributes<T extends EventTarget = HTMLQuoteElement>
    extends PlainAttrs<_preact.BlockquoteHTMLAttributes<T>> {}

  export interface ButtonHTMLAttributes<T extends EventTarget = HTMLButtonElement>
    extends Omit<PlainAttrs<_preact.ButtonHTMLAttributes<T>>, "onChange"> {
    onChange?: ChangeEventHandler<T> | undefined;
  }

  export interface CanvasHTMLAttributes<T extends EventTarget = HTMLCanvasElement>
    extends PlainAttrs<_preact.CanvasHTMLAttributes<T>> {}

  export interface ColHTMLAttributes<T extends EventTarget = HTMLTableColElement>
    extends PlainAttrs<_preact.ColHTMLAttributes<T>> {}

  export interface ColgroupHTMLAttributes<T extends EventTarget = HTMLTableColElement>
    extends PlainAttrs<_preact.ColgroupHTMLAttributes<T>> {}

  export interface DataHTMLAttributes<T extends EventTarget = HTMLDataElement>
    extends PlainAttrs<_preact.DataHTMLAttributes<T>> {}

  export interface DetailsHTMLAttributes<T extends EventTarget = HTMLDetailsElement>
    extends PlainAttrs<_preact.DetailsHTMLAttributes<T>> {}

  export interface DelHTMLAttributes<T extends EventTarget = HTMLModElement>
    extends PlainAttrs<_preact.DelHTMLAttributes<T>> {}

  export interface DialogHTMLAttributes<T extends EventTarget = HTMLDialogElement>
    extends PlainAttrs<_preact.DialogHTMLAttributes<T>> {}

  export interface EmbedHTMLAttributes<T extends EventTarget = HTMLEmbedElement>
    extends PlainAttrs<_preact.EmbedHTMLAttributes<T>> {}

  export interface FieldsetHTMLAttributes<T extends EventTarget = HTMLFieldSetElement>
    extends PlainAttrs<_preact.FieldsetHTMLAttributes<T>> {}

  export interface FormHTMLAttributes<T extends EventTarget = HTMLFormElement>
    extends Omit<PlainAttrs<_preact.FormHTMLAttributes<T>>, "onChange"> {
    onChange?: ChangeEventHandler<T> | undefined;
  }

  export interface IframeHTMLAttributes<T extends EventTarget = HTMLIFrameElement>
    extends PlainAttrs<_preact.IframeHTMLAttributes<T>> {}

  export interface ImgHTMLAttributes<T extends EventTarget = HTMLImageElement>
    extends Omit<PlainAttrs<_preact.LooseImgHTMLAttributes<T>>, "onChange"> {
    onChange?: ChangeEventHandler<T> | undefined;
  }

  export interface InsHTMLAttributes<T extends EventTarget = HTMLModElement>
    extends PlainAttrs<_preact.InsHTMLAttributes<T>> {}

  export interface InputHTMLAttributes<T extends EventTarget = HTMLInputElement>
    extends Omit<PlainAttrs<_preact.LooseInputHTMLAttributes<T>>, "onChange" | "type"> {
    type?: HTMLInputTypeAttribute | undefined;
    onChange?: ChangeEventHandler<T> | undefined;
  }

  export interface KeygenHTMLAttributes<T extends EventTarget = HTMLElement>
    extends PlainAttrs<_preact.KeygenHTMLAttributes<T>> {}

  export interface LabelHTMLAttributes<T extends EventTarget = HTMLLabelElement>
    extends Omit<PlainAttrs<_preact.LabelHTMLAttributes<T>>, "onChange"> {
    onChange?: ChangeEventHandler<T> | undefined;
  }

  export interface LiHTMLAttributes<T extends EventTarget = HTMLLIElement>
    extends PlainAttrs<_preact.LiHTMLAttributes<T>> {}

  export interface LinkHTMLAttributes<T extends EventTarget = HTMLLinkElement>
    extends PlainAttrs<_preact.LinkHTMLAttributes<T>> {}

  export interface MapHTMLAttributes<T extends EventTarget = HTMLMapElement>
    extends PlainAttrs<_preact.MapHTMLAttributes<T>> {}

  export interface MenuHTMLAttributes<T extends EventTarget = HTMLMenuElement>
    extends PlainAttrs<_preact.MenuHTMLAttributes<T>> {}

  export interface MediaHTMLAttributes<T extends EventTarget = HTMLMediaElement>
    extends PlainAttrs<_preact.MediaHTMLAttributes<T>> {}

  export interface MetaHTMLAttributes<T extends EventTarget = HTMLMetaElement>
    extends PlainAttrs<_preact.MetaHTMLAttributes<T>> {}

  export interface MeterHTMLAttributes<T extends EventTarget = HTMLMeterElement>
    extends PlainAttrs<_preact.MeterHTMLAttributes<T>> {}

  export interface QuoteHTMLAttributes<T extends EventTarget = HTMLQuoteElement>
    extends PlainAttrs<_preact.QuoteHTMLAttributes<T>> {}

  export interface ObjectHTMLAttributes<T extends EventTarget = HTMLObjectElement>
    extends PlainAttrs<_preact.ObjectHTMLAttributes<T>> {}

  export interface OlHTMLAttributes<T extends EventTarget = HTMLOListElement>
    extends PlainAttrs<_preact.OlHTMLAttributes<T>> {}

  export interface OptgroupHTMLAttributes<T extends EventTarget = HTMLOptGroupElement>
    extends PlainAttrs<_preact.OptgroupHTMLAttributes<T>> {}

  export interface OptionHTMLAttributes<T extends EventTarget = HTMLOptionElement>
    extends PlainAttrs<_preact.OptionHTMLAttributes<T>> {}

  export interface OutputHTMLAttributes<T extends EventTarget = HTMLOutputElement>
    extends PlainAttrs<_preact.OutputHTMLAttributes<T>> {}

  export interface ParamHTMLAttributes<T extends EventTarget = HTMLParamElement>
    extends PlainAttrs<_preact.ParamHTMLAttributes<T>> {}

  export interface ProgressHTMLAttributes<T extends EventTarget = HTMLProgressElement>
    extends PlainAttrs<_preact.ProgressHTMLAttributes<T>> {}

  export interface SlotHTMLAttributes<T extends EventTarget = HTMLSlotElement>
    extends PlainAttrs<_preact.SlotHTMLAttributes<T>> {}

  export interface ScriptHTMLAttributes<T extends EventTarget = HTMLScriptElement>
    extends PlainAttrs<_preact.ScriptHTMLAttributes<T>> {}

  export interface SelectHTMLAttributes<T extends EventTarget = HTMLSelectElement>
    extends Omit<PlainAttrs<_preact.LooseSelectHTMLAttributes<T>>, "onChange"> {
    onChange?: ChangeEventHandler<T> | undefined;
  }

  export interface SourceHTMLAttributes<T extends EventTarget = HTMLSourceElement>
    extends PlainAttrs<_preact.SourceHTMLAttributes<T>> {}

  export interface StyleHTMLAttributes<T extends EventTarget = HTMLStyleElement>
    extends PlainAttrs<_preact.StyleHTMLAttributes<T>> {}

  export interface TableHTMLAttributes<T extends EventTarget = HTMLTableElement>
    extends PlainAttrs<_preact.TableHTMLAttributes<T>> {}

  export interface TextareaHTMLAttributes<T extends EventTarget = HTMLTextAreaElement>
    extends Omit<PlainAttrs<_preact.TextareaHTMLAttributes<T>>, "onChange"> {
    onChange?: ChangeEventHandler<T> | undefined;
  }

  export interface TdHTMLAttributes<T extends EventTarget = HTMLTableCellElement>
    extends PlainAttrs<_preact.TdHTMLAttributes<T>> {}

  export interface ThHTMLAttributes<T extends EventTarget = HTMLTableCellElement>
    extends PlainAttrs<_preact.ThHTMLAttributes<T>> {}

  export interface TimeHTMLAttributes<T extends EventTarget = HTMLTimeElement>
    extends PlainAttrs<_preact.TimeHTMLAttributes<T>> {}

  export interface TrackHTMLAttributes<T extends EventTarget = HTMLTrackElement>
    extends PlainAttrs<_preact.TrackHTMLAttributes<T>> {}

  export interface VideoHTMLAttributes<T extends EventTarget = HTMLVideoElement>
    extends PlainAttrs<_preact.VideoHTMLAttributes<T>> {}

  export interface WebViewHTMLAttributes<T extends EventTarget = HTMLElement> extends HTMLAttributes<T> {
    allowFullScreen?: boolean | undefined;
    src?: string | undefined;
  }

  export interface SVGAttributes<T extends EventTarget = SVGElement> extends PlainAttrs<_preact.SVGAttributes<T>> {}

  export interface SVGProps<T extends EventTarget = SVGSVGElement>
    extends Omit<PlainAttrs<_preact.SVGAttributes<T>>, "key" | "ref">,
      _preact.ClassAttributes<T> {}

  export type ComponentProps<C extends _compat.ElementType> = C extends keyof _preact.JSX.IntrinsicElements
    ? PlainAttrs<_preact.JSX.IntrinsicElements[C]>
    : C extends _compat.ForwardRefExoticComponent<infer P>
      ? P
      : _preact.ComponentProps<C>;

  export type ComponentPropsWithoutRef<T extends _compat.ElementType> = _compat.PropsWithoutRef<ComponentProps<T>>;

  export type ComponentPropsWithRef<C extends _compat.ElementType> = C extends new (
    props: infer P,
  ) => _preact.Component<unknown, unknown>
    ? _compat.PropsWithoutRef<P> & _compat.RefAttributes<InstanceType<C>>
    : ComponentProps<C>;
}
