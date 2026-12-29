import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";

import { cn } from "../../lib/utils";
import { usePortalScopeProps } from "../../lib/portal-scope";
import {
  type ResponsiveOverlayContextValue,
  useResponsiveRoot,
  ResponsiveDrawerShell,
  stripRadixContentProps,
} from "./responsive-overlay.js";
import { Icon } from "../../components/ui/icon.js";

interface ResponsiveDialogContextValue extends ResponsiveOverlayContextValue {
  titleId: string;
  descriptionId: string;
  registerTitleId: (id: string) => () => void;
  registerDescriptionId: (id: string) => () => void;
}

const ResponsiveDialogContext =
  React.createContext<ResponsiveDialogContextValue>({
    isCompactViewport: false,
    open: false,
    onOpenChange: () => {},
    titleId: "",
    descriptionId: "",
    registerTitleId: () => () => {},
    registerDescriptionId: () => () => {},
  });

function useResponsiveDialog() {
  return React.useContext(ResponsiveDialogContext);
}

function Dialog({
  children,
  open: controlledOpen,
  onOpenChange: controlledOnChange,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Root>) {
  const responsiveRoot = useResponsiveRoot(controlledOpen, controlledOnChange);
  const generatedTitleId = React.useId();
  const generatedDescriptionId = React.useId();
  const [titleId, setTitleId] = React.useState(generatedTitleId);
  const [descriptionId, setDescriptionId] = React.useState(
    generatedDescriptionId,
  );
  const registerTitleId = React.useCallback(
    (id: string) => {
      setTitleId(id);
      return () => setTitleId(generatedTitleId);
    },
    [generatedTitleId],
  );
  const registerDescriptionId = React.useCallback(
    (id: string) => {
      setDescriptionId(id);
      return () => setDescriptionId(generatedDescriptionId);
    },
    [generatedDescriptionId],
  );
  const ctx = React.useMemo(
    () => ({
      ...responsiveRoot,
      titleId,
      descriptionId,
      registerTitleId,
      registerDescriptionId,
    }),
    [
      descriptionId,
      registerDescriptionId,
      registerTitleId,
      responsiveRoot,
      titleId,
    ],
  );

  const body = ctx.isCompactViewport ? (
    children
  ) : (
    <DialogPrimitive.Root
      open={ctx.open}
      onOpenChange={ctx.onOpenChange}
      {...props}
    >
      {children}
    </DialogPrimitive.Root>
  );

  return (
    <ResponsiveDialogContext.Provider value={ctx}>
      {body}
    </ResponsiveDialogContext.Provider>
  );
}

const DialogClose = React.forwardRef<
  HTMLButtonElement,
  React.ButtonHTMLAttributes<HTMLButtonElement>
>(({ onClick, children, ...props }, ref) => {
  const { isCompactViewport, onOpenChange } = useResponsiveDialog();

  if (isCompactViewport) {
    return (
      <button
        ref={ref}
        onClick={(event) => {
          onClick?.(event);
          if (!event.defaultPrevented) onOpenChange(false);
        }}
        {...props}
      >
        {children}
      </button>
    );
  }

  return (
    <DialogPrimitive.Close ref={ref} onClick={onClick} {...props}>
      {children}
    </DialogPrimitive.Close>
  );
});
DialogClose.displayName = "DialogClose";

const DialogOverlay = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    {...usePortalScopeProps()}
    className={cn(
      "fixed inset-0 z-50 bg-foreground/25 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0",
      className,
    )}
    {...props}
  />
));
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName;

function useChildrenRetainedWhileClosing(
  open: boolean,
  children: React.ReactNode,
) {
  const [wasOpen, setWasOpen] = React.useState(open);
  const [closing, setClosing] = React.useState(false);
  const [lastOpenChildren, setLastOpenChildren] =
    React.useState<React.ReactNode>(open ? children : null);
  if (wasOpen !== open) {
    setWasOpen(open);
    setClosing(!open);
  }
  if (open && lastOpenChildren !== children) setLastOpenChildren(children);
  const finishClosing = React.useCallback(() => {
    setClosing(false);
    setLastOpenChildren(null);
  }, []);
  return {
    content: !open && closing ? lastOpenChildren : children,
    finishClosing,
  };
}

type DialogContentProps = React.ComponentPropsWithoutRef<
  typeof DialogPrimitive.Content
> & {
  hideCloseButton?: boolean;
};

const DialogContent = React.forwardRef<HTMLDivElement, DialogContentProps>(
  ({ className, children, hideCloseButton = false, ...props }, ref) => {
    const { isCompactViewport, open, onOpenChange, titleId, descriptionId } =
      useResponsiveDialog();
    const scopeProps = usePortalScopeProps();
    const { content, finishClosing } = useChildrenRetainedWhileClosing(
      open,
      children,
    );

    if (isCompactViewport) {
      const domProps = stripRadixContentProps(props);
      return (
        <ResponsiveDrawerShell
          open={open}
          onOpenChange={onOpenChange}
          onContentAnimationEnd={(settledOpen) => {
            if (!settledOpen) finishClosing();
          }}
          labelledBy={titleId}
          describedBy={descriptionId}
        >
          <div
            ref={ref}
            className={cn(
              "grid grid-cols-[minmax(0,1fr)] gap-4 overflow-y-auto px-4 pt-2 pb-4",
              className,
              "max-w-none sm:max-w-none",
            )}
            {...domProps}
          >
            {content}
          </div>
        </ResponsiveDrawerShell>
      );
    }

    return (
      <DialogPrimitive.Portal>
        <DialogOverlay />
        <DialogPrimitive.Content
          ref={ref}
          {...scopeProps}
          onCloseAutoFocus={finishClosing}
          className={cn(
            "fixed left-[50%] top-[50%] z-50 grid w-full max-w-lg grid-cols-[minmax(0,1fr)] translate-x-[-50%] translate-y-[-50%] gap-4 border border-border bg-card p-5 shadow-none duration-150 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:slide-out-to-bottom-1 data-[state=open]:slide-in-from-bottom-1 sm:rounded-[6px]",
            className,
          )}
          {...props}
        >
          {content}
          {hideCloseButton ? null : (
            <DialogPrimitive.Close className="absolute right-4 top-4 cursor-pointer rounded-sm opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2 disabled:pointer-events-none data-[state=open]:bg-state-active data-[state=open]:text-foreground">
              <Icon name="X" className="h-4 w-4" />
              <span className="sr-only">Close</span>
            </DialogPrimitive.Close>
          )}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    );
  },
);
DialogContent.displayName = "DialogContent";

const DialogHeader = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    className={cn("flex flex-col space-y-1.5 text-left", className)}
    {...props}
  />
);
DialogHeader.displayName = "DialogHeader";

const DialogTitle = React.forwardRef<
  HTMLHeadingElement,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, id, children, ...props }, ref) => {
  const { isCompactViewport, titleId, registerTitleId } = useResponsiveDialog();
  const resolvedId = id ?? titleId;
  React.useLayoutEffect(() => {
    if (!isCompactViewport) return;
    return registerTitleId(resolvedId);
  }, [isCompactViewport, registerTitleId, resolvedId]);

  if (isCompactViewport) {
    return (
      <h2
        ref={ref}
        id={resolvedId}
        className={cn("text-base font-semibold leading-none tracking-tight", className)}
        {...props}
      >
        {children}
      </h2>
    );
  }
  return (
    <DialogPrimitive.Title
      ref={ref}
      {...(id === undefined ? {} : { id })}
      className={cn("text-base font-semibold leading-none tracking-tight", className)}
      {...props}
    >
      {children}
    </DialogPrimitive.Title>
  );
});
DialogTitle.displayName = "DialogTitle";

const DialogDescription = React.forwardRef<
  React.ComponentRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, id, children, ...props }, ref) => {
  const { isCompactViewport, descriptionId, registerDescriptionId } =
    useResponsiveDialog();
  const resolvedId = id ?? descriptionId;
  React.useLayoutEffect(() => {
    if (!isCompactViewport) return;
    return registerDescriptionId(resolvedId);
  }, [isCompactViewport, registerDescriptionId, resolvedId]);

  if (isCompactViewport) {
    return (
      <p
        ref={ref}
        id={resolvedId}
        className={cn("text-sm text-muted-foreground", className)}
        {...props}
      >
        {children}
      </p>
    );
  }
  return (
    <DialogPrimitive.Description
      ref={ref}
      {...(id === undefined ? {} : { id })}
      className={cn("text-sm text-muted-foreground", className)}
      {...props}
    >
      {children}
    </DialogPrimitive.Description>
  );
});
DialogDescription.displayName = DialogPrimitive.Description.displayName;

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
};
