'use client';

/**
 * User accounts (List template, primary admin only): one login per business partner.
 * "Add user" opens the create form in a dialog; each partner row's menu has "Change email" (the
 * partner confirms the address through a mailed link), "Send password link" (the partner chooses
 * their own password) and Delete, which asks first. The requests are in lib/query/users.ts;
 * the server decides who may do what.
 */
import * as React from 'react';
import { Check, Copy, Info, KeyRound, Loader2, Mail, Plus, ShieldCheck, Trash2 } from 'lucide-react';

import { toast } from '@/lib/toast';
import { invalidateUsers, useUsers, usePartnerOptions, userWrites, type AppUser } from '@/lib/query/users';
import { usePartner } from '../contexts/PartnerContext';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ConfirmDialog } from '@/components/kit/confirm-dialog';
import { DataTable, type DataTableColumn } from '@/components/kit/data-table';
import { EmptyState } from '@/components/kit/empty-state';
import { ErrorState, errorMessage } from '@/components/kit/error-state';
import { FormField } from '@/components/kit/form-field';
import { NativeSelect } from '@/components/kit/native-select';
import { PageContainer, PageSkeleton } from '@/components/kit/page-container';
import { iconOnPhone, PageHeader } from '@/components/kit/page-header';
import { ResponsiveDialog } from '@/components/kit/responsive-dialog';
import { RowActions, type RowAction } from '@/components/kit/row-actions';
import { StatusBadge } from '@/components/kit/status-badge';

const EMPTY_FORM = { name: '', email: '', partnerId: '', role: 'partner' };

export default function UsersPage() {
  return (
    <PageContainer className="max-w-5xl">
      <Users />
    </PageContainer>
  );
}

function RoleBadge({ user }: { user: AppUser }) {
  const primary = !user.dataOwnerId;
  return (
    <span className="inline-flex h-6 items-center gap-1 whitespace-nowrap rounded-full border bg-muted px-2 text-xs font-medium text-muted-foreground">
      {primary ? <ShieldCheck aria-hidden="true" className="h-3.5 w-3.5" /> : null}
      {primary ? 'Primary Admin' : 'Partner'}
    </span>
  );
}

/** The login email, whether the partner confirmed it, and a new one that is waiting. */
function EmailStatus({ user }: { user: AppUser }) {
  return (
    <div className="space-y-1 text-sm">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="break-all text-muted-foreground">{user.email}</span>
        {user.dataOwnerId ? (
          user.emailVerifiedAt ? <StatusBadge status="Paid" label="Verified" /> : <StatusBadge status="Pending" label="Not verified" />
        ) : null}
      </div>
      {user.pendingEmail ? (
        <p className="break-all text-xs text-muted-foreground">Waiting for the partner to verify {user.pendingEmail}</p>
      ) : null}
    </div>
  );
}

function verificationToast(email: string, sent: boolean) {
  if (sent) toast.success('Verification link sent', { description: `${email} is used once the partner opens the link and confirms.` });
  else toast.error("The verification email couldn't be sent", { description: `${email} is saved. Try again from Change email in the row menu.` });
}

function Users() {
  const { isPrimaryAdmin, currentUser, loading: profileLoading, error: profileError, refreshPartners } = usePartner();
  const users = useUsers(isPrimaryAdmin);
  const partners = usePartnerOptions(isPrimaryAdmin);
  const [formOpen, setFormOpen] = React.useState(false);
  const [deleting, setDeleting] = React.useState<AppUser | null>(null);
  const [changingEmail, setChangingEmail] = React.useState<AppUser | null>(null);
  const [sendingLink, setSendingLink] = React.useState<AppUser | null>(null);

  if (profileLoading) return <PageSkeleton rows={4} />;

  // The account could not be read at all (PartnerContext keeps it even when only the partners list failed).
  if (!currentUser && profileError) {
    return <ErrorState title="Couldn't check your account" error={profileError} onRetry={() => void refreshPartners()} />;
  }

  if (!isPrimaryAdmin) {
    return (
      <div className="rounded-lg border border-warning-border bg-warning-subtle px-4 py-3 text-sm text-warning-text" role="status">
        Only the primary admin can manage user accounts.
      </div>
    );
  }

  const rows = users.data?.users ?? [];
  const assignedPartnerIds = new Set(rows.filter((u) => u.partnerId).map((u) => u.partnerId));

  const deleteUser = async (user: AppUser, reason: string) => {
    try {
      await userWrites.remove(user.id, reason);
    } catch (error) {
      toast.error(`Couldn't delete ${user.name}'s login`, { description: errorMessage(error) ?? 'Failed to delete user' });
      return;
    }
    toast.success('Login account deleted', { description: user.name });
    void invalidateUsers();
  };

  const rowActions = (u: AppUser): RowAction[] => [
    { label: 'Change email', icon: Mail, opensDialog: true, onSelect: () => setChangingEmail(u) },
    { label: 'Send password link', icon: KeyRound, opensDialog: true, onSelect: () => setSendingLink(u) },
    { label: 'Delete', icon: Trash2, destructive: true, separatorBefore: true, opensDialog: true, onSelect: () => setDeleting(u) },
  ];

  const columns: DataTableColumn<AppUser>[] = [
    { id: 'name', header: 'Name', cell: (u) => <span className="font-medium text-foreground">{u.name}</span> },
    { id: 'email', header: 'Email', cell: (u) => <EmailStatus user={u} /> },
    { id: 'role', header: 'Role', cell: (u) => <RoleBadge user={u} /> },
    { id: 'partner', header: 'Partner', cell: (u) => u.partner?.name || <span className="text-muted-foreground">—</span> },
    {
      id: 'actions',
      header: <span className="sr-only">Actions</span>,
      align: 'right',
      cell: (u) =>
        !u.dataOwnerId ? (
          <span className="text-xs text-muted-foreground">Protected</span>
        ) : (
          <RowActions actions={rowActions(u)} label={`Actions for ${u.name}`} />
        ),
    },
  ];

  return (
    <div>
      <PageHeader
        title="User accounts"
        count={users.data ? rows.length : undefined}
        description="Create individual login accounts for each business partner. They will log in directly — no partner selection popup."
        actions={
          <Button className={iconOnPhone} onClick={() => setFormOpen(true)}>
            <Plus aria-hidden="true" />
            <span className="max-sm:sr-only">Add user</span>
          </Button>
        }
      />

      {users.error && rows.length === 0 ? (
        <div className="rounded-xl border bg-card">
          <ErrorState title="Couldn't load user accounts" error={users.error} onRetry={() => void users.mutate()} />
        </div>
      ) : (
        <DataTable<AppUser>
          label="User accounts"
          mode="client"
          columns={columns}
          rows={rows}
          getRowId={(u) => u.id}
          isInitialLoading={!users.data && !users.error}
          isRefreshing={users.isValidating && !!users.data}
          skeletonRows={3}
          emptyState={<EmptyState title="No user accounts yet" description="Add a login for each business partner." />}
          renderCard={(u) => (
            <div className="space-y-2">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="font-medium text-foreground">{u.name}</p>
                  <EmailStatus user={u} />
                </div>
                <RoleBadge user={u} />
              </div>
              <div className="flex items-center justify-between gap-2 text-sm">
                <span className="text-muted-foreground">
                  Partner: <span className="text-foreground">{u.partner?.name || '—'}</span>
                </span>
                {!u.dataOwnerId ? (
                  <span className="text-xs text-muted-foreground">Protected</span>
                ) : (
                  <RowActions actions={rowActions(u)} label={`Actions for ${u.name}`} />
                )}
              </div>
            </div>
          )}
        />
      )}

      <div className="mt-4 flex gap-3 rounded-lg border border-info-border bg-info-subtle p-4 text-sm text-info-text">
        <Info aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
        <p>
          <strong>How it works:</strong> Each partner has their own login, linked to their partner profile. A new business partner gets a login
          automatically, with a made-up email and no usable password. From its row menu, choose Change email to enter the partner&apos;s real
          address, which they confirm from their inbox, and Send password link so they can choose their own password. Only you can start either. Your existing primary admin account keeps full access and can still switch partners from the header.
        </p>
      </div>

      <CreateUserDialog
        open={formOpen}
        onOpenChange={setFormOpen}
        partners={partners.data?.partners ?? []}
        assignedPartnerIds={assignedPartnerIds}
      />

      <ChangeEmailDialog user={changingEmail} onOpenChange={(open) => !open && setChangingEmail(null)} />
      <PasswordLinkDialog user={sendingLink} onOpenChange={(open) => !open && setSendingLink(null)} />

      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={deleting ? `Delete login account for "${deleting.name}"?` : 'Delete login account?'}
        description="This cannot be undone. The partner's records stay; only their login is removed."
        confirmLabel="Delete login"
        requireReason
        onConfirm={async (reason = '') => {
          if (deleting) await deleteUser(deleting, reason);
        }}
      />
    </div>
  );
}

function CreateUserDialog({
  open,
  onOpenChange,
  partners,
  assignedPartnerIds,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  partners: { id: number; name: string }[];
  assignedPartnerIds: Set<number | null | undefined>;
}) {
  const formId = React.useId();
  const [formData, setFormData] = React.useState(EMPTY_FORM);
  const [submitting, setSubmitting] = React.useState(false);
  const [formError, setFormError] = React.useState<string | null>(null);

  // A fresh form each time the dialog opens.
  React.useEffect(() => {
    if (!open) return;
    setFormData(EMPTY_FORM);
    setFormError(null);
    setSubmitting(false);
  }, [open]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setFormError(null);
    try {
      const created = await userWrites.create({
        ...formData,
        partnerId: formData.partnerId ? parseInt(formData.partnerId) : null,
      });
      toast.success('Login account created', { description: created.name });
      verificationToast(created.email, created.verificationSent);
      void invalidateUsers();
      onOpenChange(false);
    } catch (err) {
      setFormError(errorMessage(err) ?? 'Failed to create user');
      setSubmitting(false);
    }
  };

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={(next) => !submitting && onOpenChange(next)}
      title="Create partner login"
      description="The partner is mailed a link to verify this email. Then send them a password link from the row menu."
      size="lg"
      footer={
        <>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
            Cancel
          </Button>
          <Button type="submit" form={formId} disabled={submitting} aria-busy={submitting || undefined}>
            {submitting ? <Loader2 aria-hidden="true" className="motion-safe:animate-spin" /> : null}
            {submitting ? 'Creating…' : 'Create login account'}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={handleCreate} className="space-y-4">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <FormField label="Name" required>
            <Input
              type="text"
              autoComplete="off"
              value={formData.name}
              onChange={(e) => setFormData({ ...formData, name: e.target.value })}
              placeholder="Partner's display name"
            />
          </FormField>
          <FormField label="Email" required>
            <Input
              type="email"
              autoComplete="off"
              value={formData.email}
              onChange={(e) => setFormData({ ...formData, email: e.target.value })}
              placeholder="partner@email.com"
            />
          </FormField>
          <FormField label="Linked partner" required>
            <NativeSelect
              value={formData.partnerId}
              onChange={(e) => setFormData({ ...formData, partnerId: e.target.value })}
              placeholder="Select partner..."
              options={partners.map((p) => ({
                value: String(p.id),
                label: `${p.name}${assignedPartnerIds.has(p.id) ? ' (has account)' : ''}`,
                disabled: assignedPartnerIds.has(p.id),
              }))}
            />
          </FormField>
        </div>
        {formError ? (
          <p role="alert" className="rounded-md border border-destructive-border bg-destructive-subtle px-3 py-2 text-sm text-destructive-text">
            {formError}
          </p>
        ) : null}
      </form>
    </ResponsiveDialog>
  );
}

function FormAlert({ children }: { children: React.ReactNode }) {
  return (
    <p role="alert" className="rounded-md border border-destructive-border bg-destructive-subtle px-3 py-2 text-sm text-destructive-text">
      {children}
    </p>
  );
}

function ChangeEmailDialog({ user, onOpenChange }: { user: AppUser | null; onOpenChange: (open: boolean) => void }) {
  const formId = React.useId();
  const [email, setEmail] = React.useState('');
  const [submitting, setSubmitting] = React.useState(false);
  const [formError, setFormError] = React.useState<string | null>(null);

  // A fresh form each time the dialog opens; an address still waiting is filled in to resend.
  React.useEffect(() => {
    if (!user) return;
    setEmail(user.pendingEmail ?? '');
    setFormError(null);
    setSubmitting(false);
  }, [user]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || submitting) return;
    setSubmitting(true);
    setFormError(null);
    try {
      const result = await userWrites.changeEmail(user.id, email);
      if (result.verified) toast.success('Email change cancelled', { description: `${result.email} stays the login email.` });
      else verificationToast(result.email, result.verificationSent);
      void invalidateUsers();
      onOpenChange(false);
    } catch (err) {
      setFormError(errorMessage(err) ?? 'Failed to change the email');
      setSubmitting(false);
    }
  };

  return (
    <ResponsiveDialog
      open={user !== null}
      onOpenChange={(next) => !submitting && onOpenChange(next)}
      title={user ? `Change email for ${user.name}` : 'Change email'}
      description="The partner is mailed a verification link. The new address is used once they open it and confirm."
      footer={
        <>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>
            Cancel
          </Button>
          <Button type="submit" form={formId} disabled={submitting} aria-busy={submitting || undefined}>
            {submitting ? <Loader2 aria-hidden="true" className="motion-safe:animate-spin" /> : null}
            {submitting ? 'Sending…' : 'Send verification link'}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={handleSubmit} className="space-y-4">
        <FormField label="Partner's email" required description={user ? `Current login email: ${user.email}` : undefined}>
          <Input type="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="partner@email.com" />
        </FormField>
        {formError ? <FormAlert>{formError}</FormAlert> : null}
      </form>
    </ResponsiveDialog>
  );
}

function PasswordLinkDialog({ user, onOpenChange }: { user: AppUser | null; onOpenChange: (open: boolean) => void }) {
  const [busy, setBusy] = React.useState<'email' | 'copy' | null>(null);
  const [link, setLink] = React.useState<{ url: string; hours: number } | null>(null);
  const [copied, setCopied] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const linkRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    if (!user) return;
    setBusy(null);
    setLink(null);
    setCopied(false);
    setError(null);
  }, [user]);

  const send = async (delivery: 'email' | 'copy') => {
    if (!user || busy) return;
    setBusy(delivery);
    setError(null);
    try {
      const result = await userWrites.passwordLink(user.id, delivery);
      if (result.url) {
        setLink({ url: result.url, hours: result.expiresInHours });
      } else {
        toast.success('Password link sent', { description: `${result.email}. It works once and expires in ${result.expiresInHours} hours.` });
        onOpenChange(false);
      }
    } catch (err) {
      setError(errorMessage(err) ?? 'Failed to create the password link');
    }
    setBusy(null);
  };

  const copy = async () => {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link.url);
      setCopied(true);
    } catch {
      // No clipboard access (e.g. plain http): select it so it can be copied by hand.
      linkRef.current?.select();
      setError("Couldn't copy automatically. The link is selected: copy it by hand.");
    }
  };

  return (
    <ResponsiveDialog
      open={user !== null}
      onOpenChange={(next) => !busy && onOpenChange(next)}
      title={user ? `Password link for ${user.name}` : 'Password link'}
      description="The partner opens the link and chooses their own password. Their present password works until then."
      footer={
        link ? (
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            Done
          </Button>
        ) : (
          <>
            <Button type="button" variant="outline" onClick={() => void send('copy')} disabled={busy !== null} aria-busy={busy === 'copy' || undefined}>
              {busy === 'copy' ? <Loader2 aria-hidden="true" className="motion-safe:animate-spin" /> : null}
              Create link to share
            </Button>
            <Button type="button" onClick={() => void send('email')} disabled={busy !== null || !user?.emailVerifiedAt} aria-busy={busy === 'email' || undefined}>
              {busy === 'email' ? <Loader2 aria-hidden="true" className="motion-safe:animate-spin" /> : null}
              Email the link
            </Button>
          </>
        )
      }
    >
      <div className="space-y-4 text-sm">
        {link ? (
          <>
            <FormField label="Password link" description={`Works once and expires in ${link.hours} hours. Share it with ${user?.name ?? 'the partner'} only: whoever opens it can set the password.`}>
              <Input ref={linkRef} readOnly value={link.url} onFocus={(e) => e.currentTarget.select()} />
            </FormField>
            <Button type="button" onClick={() => void copy()}>
              {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
              {copied ? 'Copied' : 'Copy link'}
            </Button>
          </>
        ) : user?.emailVerifiedAt ? (
          <p className="break-words text-muted-foreground">Email it to {user.email}, or create a link to share yourself, for example on WhatsApp.</p>
        ) : (
          <p className="break-words text-muted-foreground">
            {user?.email} is not verified, so the link can&apos;t be emailed. Create a link and share it yourself, for example on WhatsApp.
          </p>
        )}
        {error ? <FormAlert>{error}</FormAlert> : null}
      </div>
    </ResponsiveDialog>
  );
}
