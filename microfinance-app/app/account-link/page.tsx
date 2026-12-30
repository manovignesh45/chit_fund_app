'use client';

/**
 * Where the links sent to a partner open (lib/accountLinks.ts): confirm an email address, or
 * choose a password. Public and rendered without the app shell. The token is in the URL fragment
 * (never sent to the server by the browser); opening the page only asks what the link is for, and
 * nothing changes until the button is pressed.
 */
import React, { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import PasswordInput from '../components/ui/PasswordInput';
import { FormField } from '@/components/kit/form-field';
import { Button } from '@/components/ui/button';

interface LinkInfo {
  purpose: 'verify-email' | 'set-password';
  name: string;
  email: string;
}

async function post<T>(action: string, body: unknown): Promise<T> {
  const response = await fetch(`/api/user?action=${action}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(() => {
    throw new Error("Couldn't reach the server. Check your connection and try again.");
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(data?.error ?? (response.status === 429 ? 'Too many tries. Wait a minute and try again.' : 'Something went wrong. Try again.'));
  }
  return data as T;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : 'Something went wrong. Try again.');

export default function AccountLinkPage() {
  const [token, setToken] = useState('');
  const [info, setInfo] = useState<LinkInfo | null>(null);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [done, setDone] = useState(false);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');

  useEffect(() => {
    // Also when another link is opened in the same tab: only the fragment changes then.
    let current = 0;
    const load = async () => {
      const request = ++current;
      const value = window.location.hash.slice(1);
      setToken(value);
      setInfo(null);
      setLinkError(null);
      setError(null);
      setDone(false);
      setPassword('');
      setConfirm('');
      try {
        const next = await post<LinkInfo>('link-info', { token: value });
        if (request === current) setInfo(next);
      } catch (err) {
        if (request === current) setLinkError(messageOf(err));
      }
    };
    void load();
    window.addEventListener('hashchange', load);
    return () => {
      current = -1;
      window.removeEventListener('hashchange', load);
    };
  }, []);

  const verify = info?.purpose === 'verify-email';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (!verify && password.length < 8) return setError('Password must be at least 8 characters.');
    if (!verify && password !== confirm) return setError('The passwords do not match.');
    setSubmitting(true);
    setError(null);
    try {
      await post(verify ? 'verify-email' : 'set-password', verify ? { token } : { token, newPassword: password });
      setDone(true);
    } catch (err) {
      setError(messageOf(err));
    }
    setSubmitting(false);
  };

  const heading = done
    ? verify ? 'Email verified' : 'Password saved'
    : info ? (verify ? 'Verify your email' : 'Choose your password') : linkError ? "This link can't be used" : 'Checking your link…';

  return (
    <div className="flex min-h-dvh items-center justify-center bg-background px-4 py-12 sm:px-6 lg:px-8">
      <div className="w-full max-w-md space-y-6 rounded-xl border bg-card p-6 text-card-foreground shadow-md sm:p-10">
        <div className="text-center">
          <p className="text-sm font-medium text-muted-foreground">AM Fincorp</p>
          <h1 className="mt-1 text-2xl font-bold tracking-tight text-foreground" aria-live="polite">{heading}</h1>
        </div>

        {linkError ? <p role="alert" className="text-sm text-muted-foreground">{linkError}</p> : null}

        {info && done ? (
          <div className="space-y-5">
            <p className="break-words text-sm text-muted-foreground">
              {verify
                ? `${info.email} is now your login email. Your password has not changed.`
                : 'Sign in with your new password. Any device that was signed in to your account has been signed out.'}
            </p>
            <Button asChild className="w-full">
              <a href="/login">Go to sign in</a>
            </Button>
          </div>
        ) : null}

        {info && !done ? (
          <form className="space-y-5" onSubmit={handleSubmit}>
            <p className="break-words text-sm text-muted-foreground">
              {verify
                ? <>Hello {info.name}. Confirm that <strong className="text-foreground">{info.email}</strong> is your address. It becomes the email you sign in with.</>
                : <>Hello {info.name}. This password is for your login <strong className="text-foreground">{info.email}</strong>.</>}
            </p>
            {!verify ? (
              <>
                <input type="hidden" name="username" autoComplete="username" value={info.email} readOnly />
                <FormField label="New password" required description="At least 8 characters.">
                  <PasswordInput minLength={8} autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
                </FormField>
                <FormField label="Confirm password" required>
                  <PasswordInput autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} />
                </FormField>
              </>
            ) : null}
            {error ? (
              <p role="alert" className="rounded-md border border-destructive-border bg-destructive-subtle px-3 py-2 text-sm text-destructive-text">
                {error}
              </p>
            ) : null}
            <Button type="submit" disabled={submitting} className="w-full" aria-busy={submitting || undefined}>
              {submitting ? <Loader2 aria-hidden="true" className="motion-safe:animate-spin" /> : null}
              {verify ? 'Verify email' : 'Save password'}
            </Button>
          </form>
        ) : null}
      </div>
    </div>
  );
}
