'use client';

/**
 * Settings, superadmin only: turn on two-step login (lib/twoStep.ts). Password, then the QR code
 * and a first code, then the backup codes, which are shown once. Turning it off is only possible
 * on the server (scripts/superadmin.ts).
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import useSWR from 'swr';
import { Check, Copy, Loader2 } from 'lucide-react';
import { encode } from 'uqr';
import { apiFetch } from '@/lib/query/fetcher';
import { toast } from '@/lib/toast';
import PasswordInput from '../components/ui/PasswordInput';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ErrorState, errorMessage } from '@/components/kit/error-state';
import { FormField } from '@/components/kit/form-field';
import { FormSection } from '@/components/kit/form-section';
import { ResponsiveDialog } from '@/components/kit/responsive-dialog';
import { StatusBadge } from '@/components/kit/status-badge';

const STATUS_URL = '/user?action=two-step';

interface Status {
  enabledAt: string | null;
  backupCodesLeft: number;
}

const post = <T,>(action: string, body: unknown) => apiFetch<T>(`/user?action=${action}`, { method: 'POST', body });

export default function TwoStepSettings() {
  const status = useSWR<Status>(STATUS_URL);
  const [open, setOpen] = useState(false);
  const on = !!status.data?.enabledAt;

  return (
    <FormSection
      title="Two-step login"
      description="After your password, sign in with a code from an authenticator app on your phone."
      columns={1}
    >
      {status.error && !status.data ? (
        <ErrorState compact title="Couldn't check two-step login" error={status.error} onRetry={() => void status.mutate()} />
      ) : !status.data ? null : on ? (
        <div className="space-y-2 text-sm text-muted-foreground">
          <StatusBadge status="Paid" label="On" />
          <p>
            {status.data.backupCodesLeft} of 10 backup codes left. Changing your phone, or need new backup codes? Turn two-step login off with the
            superadmin script on the server, then set it up again here.
          </p>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <StatusBadge status="Pending" label="Off" />
          <Button type="button" onClick={() => setOpen(true)}>
            Set up two-step login
          </Button>
        </div>
      )}
      <SetupDialog open={open} onClose={() => setOpen(false)} onEnabled={() => void status.mutate()} />
    </FormSection>
  );
}

/** Black on white in both themes, with the margin scanners need. */
function QrCode({ text }: { text: string }) {
  const { size, path } = useMemo(() => {
    const qr = encode(text, { ecc: 'M', border: 4 });
    const cells = qr.data.flatMap((row, y) => row.flatMap((dark, x) => (dark ? [`M${x} ${y}h1v1h-1z`] : [])));
    return { size: qr.size, path: cells.join('') };
  }, [text]);
  return (
    <svg viewBox={`0 0 ${size} ${size}`} role="img" aria-label="QR code for your authenticator app" shapeRendering="crispEdges" className="mx-auto h-52 w-52 rounded-md border">
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
}

function SetupDialog({ open, onClose, onEnabled }: { open: boolean; onClose: () => void; onEnabled: () => void }) {
  const formId = React.useId();
  const [password, setPassword] = useState('');
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState('');
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);
  const [copied, setCopied] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const codesRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    if (!open) return;
    setPassword('');
    setSetup(null);
    setCode('');
    setBackupCodes(null);
    setCopied(false);
    setSubmitting(false);
    setError(null);
  }, [open]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      if (!setup) {
        setSetup(await post<{ secret: string; uri: string }>('two-step-setup', { password }));
        setPassword('');
      } else {
        setBackupCodes((await post<{ backupCodes: string[] }>('two-step-enable', { code })).backupCodes);
        onEnabled();
      }
    } catch (err) {
      setError(errorMessage(err) ?? 'Something went wrong. Try again.');
      setCode('');
    }
    setSubmitting(false);
  };

  const copyCodes = async () => {
    try {
      await navigator.clipboard.writeText(backupCodes!.join('\n'));
      setCopied(true);
    } catch {
      if (codesRef.current) window.getSelection()?.selectAllChildren(codesRef.current);
      setError("Couldn't copy automatically. The codes are selected: copy them by hand.");
    }
  };

  const finish = () => {
    toast.success('Two-step login is on', { description: 'Your other devices have been signed out.' });
    onClose();
  };

  const description = backupCodes
    ? 'Two-step login is on. Each code below works once, if you do not have your phone. They are not shown again.'
    : setup
      ? 'Scan the QR code with an authenticator app, such as Google Authenticator, then enter the code it shows.'
      : 'Enter your password to begin.';

  return (
    <ResponsiveDialog
      open={open}
      // Once the backup codes are shown, only the button closes the dialog: they cannot be shown again.
      onOpenChange={(next) => !next && !submitting && !backupCodes && onClose()}
      title={backupCodes ? 'Save your backup codes' : 'Set up two-step login'}
      description={description}
      footer={
        backupCodes ? (
          <Button type="button" onClick={finish}>
            I have saved these codes
          </Button>
        ) : (
          <>
            <Button type="button" variant="outline" onClick={onClose} disabled={submitting}>
              Cancel
            </Button>
            <Button type="submit" form={formId} disabled={submitting} aria-busy={submitting || undefined}>
              {submitting ? <Loader2 aria-hidden="true" className="motion-safe:animate-spin" /> : null}
              {setup ? 'Turn on' : 'Continue'}
            </Button>
          </>
        )
      }
    >
      <form id={formId} onSubmit={handleSubmit} className="space-y-4">
        {backupCodes ? (
          <>
            <pre ref={codesRef} className="grid grid-cols-2 gap-x-6 gap-y-1.5 rounded-md border bg-muted p-4 text-center font-mono text-sm text-foreground">
              {backupCodes.map((c) => (
                <span key={c}>{`${c}\n`}</span>
              ))}
            </pre>
            <Button type="button" variant="outline" onClick={() => void copyCodes()}>
              {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
              {copied ? 'Copied' : 'Copy codes'}
            </Button>
            <p className="text-sm text-muted-foreground">Keep them somewhere safe that is not only on your phone.</p>
          </>
        ) : setup ? (
          <>
            <QrCode text={setup.uri} />
            <p className="text-center text-xs text-muted-foreground">
              Can&apos;t scan it? Enter this key in the app:
              <span className="mt-1 block break-all font-mono text-sm text-foreground">{setup.secret.match(/.{1,4}/g)!.join(' ')}</span>
            </p>
            <FormField label="6-digit code" required>
              <Input key="code" inputMode="numeric" autoComplete="one-time-code" maxLength={7} value={code} onChange={(e) => setCode(e.target.value)} />
            </FormField>
          </>
        ) : (
          <FormField label="Your password" required>
            <PasswordInput autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
          </FormField>
        )}
        {error ? (
          <p role="alert" className="rounded-md border border-destructive-border bg-destructive-subtle px-3 py-2 text-sm text-destructive-text">
            {error}
          </p>
        ) : null}
      </form>
    </ResponsiveDialog>
  );
}
