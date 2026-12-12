'use client';

import * as React from 'react';
import { Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { errorMessage } from './error-state';
import { FormField } from './form-field';

/** Shortest reason accepted (after trimming); matches the server's rule in lib/audit/reason.ts. */
export const CONFIRM_REASON_MIN = 5;
/** The audit log keeps at most this many characters of a reason (lib/audit/context.ts REASON_MAX). */
export const CONFIRM_REASON_MAX = 500;

export interface ConfirmDialogProps {
  title: React.ReactNode;
  description?: React.ReactNode;
  /** Extra content between the description and the buttons (e.g. what will be deleted). */
  children?: React.ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  /** 'destructive' (default) for deletes and other irreversible actions. */
  tone?: 'destructive' | 'default';
  /**
   * Runs on confirm. While its promise is pending the buttons are disabled; on
   * success the dialog closes; if it throws, the dialog stays open with the error.
   * With `requireReason` it receives the trimmed reason; otherwise no argument.
   */
  onConfirm: (reason?: string) => void | Promise<void>;
  /**
   * Ask why (deletes of money records): a required text box; confirm stays disabled until it
   * holds at least 5 characters. The reason is passed to `onConfirm` and is cleared on close.
   */
  requireReason?: boolean;
  reasonLabel?: React.ReactNode;
  reasonPlaceholder?: string;
  /** Uncontrolled use: the element that opens the dialog. */
  trigger?: React.ReactElement;
  /** Controlled use (e.g. opened from a menu). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Where focus goes on close when there is no trigger (defaults to the element focused before opening). */
  returnFocusRef?: React.RefObject<HTMLElement | null>;
}

/** Confirmation for destructive actions: replaces window.confirm and the copy-pasted delete modals. */
export function ConfirmDialog({
  title,
  description,
  children,
  confirmLabel = 'Delete',
  cancelLabel = 'Cancel',
  tone = 'destructive',
  onConfirm,
  trigger,
  open: openProp,
  onOpenChange,
  returnFocusRef,
  requireReason = false,
  reasonLabel = 'Reason for deleting',
  reasonPlaceholder = 'For example: entered twice by mistake',
}: ConfirmDialogProps) {
  const [openState, setOpenState] = React.useState(false);
  const open = openProp ?? openState;
  const [pending, setPending] = React.useState(false);
  const [failure, setFailure] = React.useState<string | null>(null);
  const previousFocus = React.useRef<HTMLElement | null>(null);
  const [reason, setReason] = React.useState('');
  const reasonRef = React.useRef<HTMLTextAreaElement>(null);
  const reasonLength = reason.trim().length;
  const reasonMissing = requireReason && reasonLength < CONFIRM_REASON_MIN;

  const setOpen = React.useCallback(
    (next: boolean) => {
      if (openProp === undefined) setOpenState(next);
      onOpenChange?.(next);
    },
    [openProp, onOpenChange]
  );

  React.useEffect(() => {
    if (open) {
      previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setFailure(null);
    }
    // A reason belongs to one confirmation: start empty every time.
    setReason('');
  }, [open]);

  const confirm = async () => {
    if (reasonMissing) return;
    setPending(true);
    setFailure(null);
    try {
      await (requireReason ? onConfirm(reason.trim()) : onConfirm());
      setOpen(false);
    } catch (error) {
      setFailure(errorMessage(error) ?? 'Something went wrong. Please try again.');
    } finally {
      setPending(false);
    }
  };

  return (
    <AlertDialog open={open} onOpenChange={(next) => !pending && setOpen(next)}>
      {trigger ? <AlertDialogTrigger asChild>{trigger}</AlertDialogTrigger> : null}
      <AlertDialogContent
        onOpenAutoFocus={(event) => {
          if (!requireReason) return;
          event.preventDefault();
          reasonRef.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          if (trigger) return;
          const target = returnFocusRef?.current ?? previousFocus.current;
          if (target && target.isConnected) {
            event.preventDefault();
            target.focus();
          }
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          {description ? <AlertDialogDescription>{description}</AlertDialogDescription> : null}
        </AlertDialogHeader>
        {children}
        {requireReason ? (
          <FormField
            label={reasonLabel}
            required
            nativeRequired={false}
            description={
              reasonLength < CONFIRM_REASON_MIN
                ? `At least ${CONFIRM_REASON_MIN} characters (${CONFIRM_REASON_MIN - reasonLength} more needed). Saved in the audit log.`
                : `${reason.length}/${CONFIRM_REASON_MAX} characters. Saved in the audit log.`
            }
          >
            <Textarea
              ref={reasonRef}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder={reasonPlaceholder}
              maxLength={CONFIRM_REASON_MAX}
              rows={3}
              disabled={pending}
            />
          </FormField>
        ) : null}
        {failure ? (
          <p role="alert" className="rounded-md border border-destructive-border bg-destructive-subtle px-3 py-2 text-sm text-destructive-text">
            {failure}
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>{cancelLabel}</AlertDialogCancel>
          <Button
            variant={tone === 'destructive' ? 'destructive' : 'default'}
            onClick={confirm}
            disabled={pending || reasonMissing}
            className={cn(pending && 'cursor-wait')}
          >
            {pending ? <Loader2 aria-hidden="true" className="motion-safe:animate-spin" /> : null}
            {confirmLabel}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
