"use client";

import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
  CheckSquare,
  Pencil,
  Plus,
  Search,
  Square,
  Trash2,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { FormAlert } from "@/components/ui/form-alert";
import { showToast } from "@/lib/client-toast";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { MemberRecord } from "@/lib/members/types";
import {
  canAssignRole,
  canManageMemberRole,
  hasPermission,
  ROLE_LABELS,
  USER_ROLES,
} from "@/lib/auth/permissions";
import { formatPanelDateTime } from "@/lib/time";
import { markIntentionalSignOut } from "@/lib/client/session-guard";

type MemberRole = MemberRecord["role"];
type MemberRoleFilter = "all" | MemberRole;
type EditMemberForm = { username: string; email: string; role: MemberRole };
type CreateMemberForm = {
  firstName: string;
  lastName: string;
  username: string;
  email: string;
  department: string;
  password: string;
  confirmPassword: string;
  role: MemberRole;
};

const EMPTY_EDIT_FORM: EditMemberForm = { username: "", email: "", role: "operator" };
const EMPTY_CREATE_FORM: CreateMemberForm = {
  firstName: "",
  lastName: "",
  username: "",
  email: "",
  department: "",
  password: "",
  confirmPassword: "",
  role: "operator",
};

export default function MembersPageClient() {
  const router = useRouter();
  const [members, setMembers] = useState<MemberRecord[]>([]);
  const [currentUserId, setCurrentUserId] = useState("");
  const [currentUserRole, setCurrentUserRole] = useState<MemberRole>("operator");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [roleFilter, setRoleFilter] = useState<MemberRoleFilter>("all");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [editingMember, setEditingMember] = useState<MemberRecord | null>(null);
  const [deleteTargetIds, setDeleteTargetIds] = useState<string[]>([]);
  const [editForm, setEditForm] = useState(EMPTY_EDIT_FORM);
  const [createForm, setCreateForm] = useState<CreateMemberForm>(EMPTY_CREATE_FORM);
  const [createOpen, setCreateOpen] = useState(false);
  // Errors of the open add, edit or delete dialog, shown inside it.
  const [dialogError, setDialogError] = useState<string | null>(null);

  useEffect(() => {
    const requestedSearch = new URLSearchParams(window.location.search).get("search")?.trim();
    if (!requestedSearch) return;
    const frameId = window.requestAnimationFrame(() => setSearch(requestedSearch));
    return () => window.cancelAnimationFrame(frameId);
  }, []);

  const canManageMembers = hasPermission(currentUserRole, "members.manage");

  useEffect(() => {
    void loadMembers();
  }, []);

  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    return members.filter((member) => {
      const matchesRole = roleFilter === "all" || member.role === roleFilter;
      const searchableText = [
        member.firstName,
        member.lastName,
        member.email,
        member.username ?? "",
        member.organization ?? "",
        member.role,
      ].join(" ").toLowerCase();

      return matchesRole && (!query || searchableText.includes(query));
    });
  }, [members, roleFilter, search]);

  const totals = {
    members: members.length,
    admins: members.filter((member) => member.role === "admin").length,
    departments: new Set(members.map((member) => member.department).filter(Boolean)).size,
  };
  const selectableFilteredIds = filtered.filter((member) => canSelectMember(member)).map((member) => member.id);
  const allFilteredSelected = selectableFilteredIds.length > 0 && selectableFilteredIds.every((id) => selectedIds.has(id));
  const singleSelected = selectedIds.size === 1 ? members.find((member) => selectedIds.has(member.id)) ?? null : null;

  async function loadMembers() {
    setLoading(true);

    try {
      const response = await fetch("/api/members", { cache: "no-store" });
      const data = (await response.json().catch(() => ({}))) as {
        currentUserId?: string;
        currentUserRole?: MemberRole;
        members?: MemberRecord[];
        message?: string;
      };
      if (!response.ok) {
        throw new Error(data.message ?? "Unable to load members.");
      }

      setCurrentUserId(data.currentUserId ?? "");
      setCurrentUserRole(data.currentUserRole ?? "operator");
      setMembers(data.members ?? []);
      setSelectedIds(new Set());
      setError(null);
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : "Unable to load members.");
    } finally {
      setLoading(false);
    }
  }

  async function createMember() {
    setSaving(true);

    try {
      const response = await fetch("/api/members", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(createForm),
      });
      const data = (await response.json().catch(() => ({}))) as { member?: MemberRecord; message?: string };
      if (!response.ok || !data.member) {
        throw new Error(data.message ?? "Unable to add the member.");
      }

      setMembers((current) => sortMembers([...current, data.member as MemberRecord]));
      setCreateForm(EMPTY_CREATE_FORM);
      setCreateOpen(false);
      setDialogError(null);
      showToast(`${data.member.firstName} ${data.member.lastName} was added.`, "success");
    } catch (caughtError) {
      setDialogError(caughtError instanceof Error ? caughtError.message : "Unable to add the member.");
    } finally {
      setSaving(false);
    }
  }

  async function saveMember() {
    if (!editingMember) {
      return;
    }

    setSaving(true);

    try {
      const response = await fetch(`/api/members/${editingMember.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(editForm),
      });
      const data = (await response.json().catch(() => ({}))) as { member?: MemberRecord; message?: string };
      if (!response.ok || !data.member) {
        throw new Error(data.message ?? "Unable to update the member.");
      }

      setEditingMember(null);
      setDialogError(null);
      showToast("Member updated.", "success");
      await loadMembers();
      router.refresh();
    } catch (caughtError) {
      setDialogError(caughtError instanceof Error ? caughtError.message : "Unable to update the member.");
    } finally {
      setSaving(false);
    }
  }

  async function deleteMembersByIds(memberIds: string[]) {
    if (memberIds.length === 0) {
      return;
    }

    setSaving(true);

    try {
      const response = await fetch("/api/members", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: memberIds }),
      });
      const data = (await response.json().catch(() => ({}))) as { ids?: string[]; message?: string; signedOut?: boolean };
      if (!response.ok || !data.ids) {
        throw new Error(data.message ?? "Unable to delete the selected members.");
      }

      const deleted = new Set(data.ids);
      setMembers((current) => current.filter((member) => !deleted.has(member.id)));
      setSelectedIds(new Set());
      setDeleteTargetIds([]);
      setDialogError(null);
      if (!data.signedOut) {
        showToast(`${data.ids.length} member${data.ids.length === 1 ? "" : "s"} removed.`, "success");
      }

      if (data.signedOut) {
        markIntentionalSignOut();
        router.replace("/login?message=account-removed");
        router.refresh();
      }
    } catch (caughtError) {
      setDialogError(caughtError instanceof Error ? caughtError.message : "Unable to delete the selected members.");
    } finally {
      setSaving(false);
    }
  }

  function canSelectMember(member: MemberRecord) {
    return member.id === currentUserId
      || (canManageMembers && canManageMemberRole(currentUserRole, member.role));
  }

  function toggleSelect(member: MemberRecord) {
    if (!canSelectMember(member)) {
      return;
    }

    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(member.id)) {
        next.delete(member.id);
      } else {
        next.add(member.id);
      }
      return next;
    });
  }

  function toggleAllFiltered() {
    setSelectedIds((current) => {
      if (allFilteredSelected) {
        const next = new Set(current);
        selectableFilteredIds.forEach((id) => next.delete(id));
        return next;
      }

      return new Set([...current, ...selectableFilteredIds]);
    });
  }

  // Each dialog starts without the previous one's error.
  const deleteDialogOpen = deleteTargetIds.length > 0;
  const [shownDialog, setShownDialog] = useState({ createOpen, editingMember, deleteDialogOpen });
  if (
    shownDialog.createOpen !== createOpen
    || shownDialog.editingMember !== editingMember
    || shownDialog.deleteDialogOpen !== deleteDialogOpen
  ) {
    setShownDialog({ createOpen, editingMember, deleteDialogOpen });
    setDialogError(null);
  }

  function openEdit(member: MemberRecord) {
    if (!canSelectMember(member)) {
      setError("You can only edit your own username and email address.");
      return;
    }

    setEditingMember(member);
    setEditForm({
      username: member.username ?? "",
      email: member.email,
      role: member.role,
    });
  }

  function openDeleteConfirmation(memberIds: string[]) {
    const uniqueIds = Array.from(new Set(memberIds.filter(Boolean)));
    const allowedIds = uniqueIds.filter((id) => {
      const member = members.find((item) => item.id === id);
      return member ? canSelectMember(member) : false;
    });
    if (allowedIds.length === 0) {
      setError(canManageMembers ? "You cannot manage the selected role." : "You can only delete your own account.");
      return;
    }

    setDeleteTargetIds(allowedIds);
  }

  function closeDeleteConfirmation() {
    if (!saving) {
      setDeleteTargetIds([]);
    }
  }

  const deleteTargets = members.filter((member) => deleteTargetIds.includes(member.id));
  const deleteIncludesCurrentUser = deleteTargets.some((member) => member.id === currentUserId);

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-col gap-5">
        <div>
          <div className="flex items-baseline gap-2.5">
            <h1 className="text-2xl font-semibold tracking-tight">Members</h1>
            <span className="inline-flex items-center rounded-full border border-border/70 bg-muted/30 px-2 py-0.5 text-[11px] font-medium leading-4 tabular-nums text-muted-foreground">
              {members.length} total
            </span>
          </div>
          <p className="text-sm text-muted-foreground">
            {canManageMembers
              ? "Workspace accounts and access roles."
              : "Your workspace account."}
          </p>
        </div>
        <div className="flex flex-col gap-2 xl:flex-row xl:items-center xl:justify-between">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="relative min-w-0 sm:w-72">
            <Search className="absolute left-3 top-2.5 size-4 text-muted-foreground" />
            <Input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search members" className="pl-9" />
            </div>
            <div className="flex w-fit max-w-full items-center gap-1 overflow-x-auto rounded-md bg-muted/20 p-1" aria-label="Filter members by role">
              <RoleFilterButton active={roleFilter === "all"} onClick={() => setRoleFilter("all")}>All</RoleFilterButton>
              <RoleFilterButton active={roleFilter === "admin"} onClick={() => setRoleFilter("admin")}>Admins</RoleFilterButton>
              <RoleFilterButton active={roleFilter === "manager"} onClick={() => setRoleFilter("manager")}>Managers</RoleFilterButton>
              <RoleFilterButton active={roleFilter === "operator"} onClick={() => setRoleFilter("operator")}>Operators</RoleFilterButton>
              <RoleFilterButton active={roleFilter === "viewer"} onClick={() => setRoleFilter("viewer")}>Viewers</RoleFilterButton>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            {canManageMembers ? (
              <Button onClick={() => setCreateOpen(true)}>
                <Plus data-icon="inline-start" />
                Add member
              </Button>
            ) : null}
            <Button variant="outline" onClick={() => void loadMembers()} disabled={loading}>
              Refresh
            </Button>
          </div>
        </div>
      </header>

      {error ? <div className="rounded-md bg-destructive/10 px-4 py-3 text-sm text-destructive">{error}</div> : null}

      <p className="rounded-md bg-muted/25 px-4 py-3 text-sm text-muted-foreground">
        {totals.members} member{totals.members === 1 ? "" : "s"} · {totals.admins} admin{totals.admins === 1 ? "" : "s"} · {totals.departments} department{totals.departments === 1 ? "" : "s"}
      </p>

      {selectedIds.size > 0 ? (
        <div className="flex flex-col gap-3 rounded-md bg-sky-500/10 px-4 py-3 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <p className="text-sm font-medium">{selectedIds.size} member selected</p>
            {!canManageMembers ? <p className="text-xs text-muted-foreground">Only your account can be changed.</p> : null}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" size="sm" onClick={() => singleSelected && openEdit(singleSelected)} disabled={!singleSelected}>
              <Pencil data-icon="inline-start" />
              Edit selected
            </Button>
            <Button variant="destructive" size="sm" onClick={() => openDeleteConfirmation(Array.from(selectedIds))} disabled={saving}>
              <Trash2 data-icon="inline-start" />
              Delete selected
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setSelectedIds(new Set())}>
              Clear
            </Button>
          </div>
        </div>
      ) : null}

      <Card className="gap-0 overflow-hidden py-0">
        <CardContent className="relative p-0">
          {loading && filtered.length > 0 ? <p role="status" className="absolute right-2 top-2 z-10 rounded-md border border-border bg-background px-3 py-1 text-xs text-muted-foreground">Updating members…</p> : null}
          <div aria-busy={loading} inert={loading && filtered.length > 0}>
          <Table className="min-w-0 xl:min-w-[820px]">
            <TableHeader>
              <TableRow className="bg-muted/20 hover:bg-muted/20">
                <TableHead className="w-12 pl-4">
                  <button
                    type="button"
                    onClick={toggleAllFiltered}
                    aria-label={allFilteredSelected ? "Clear visible member selection" : "Select all visible members"}
                    title={allFilteredSelected ? "Clear visible selection" : "Select all visible members"}
                    className="-m-2 flex items-center justify-center rounded p-2 text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40"
                    disabled={selectableFilteredIds.length === 0}
                  >
                    {allFilteredSelected ? <CheckSquare className="size-4 text-primary" /> : <Square className="size-4" />}
                  </button>
                </TableHead>
                <TableHead className="xl:min-w-[250px]">Member</TableHead>
                <TableHead>Access</TableHead>
                {/* Narrow screens keep the member, access and actions in view; the rest is in the edit dialog. */}
                <TableHead className="hidden xl:table-cell">Username</TableHead>
                <TableHead className="hidden xl:table-cell">Department</TableHead>
                <TableHead className="hidden xl:table-cell">Joined</TableHead>
                <TableHead className="w-24 pr-6 text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading && filtered.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={7} className="py-8 text-center text-sm text-muted-foreground">Loading members...</TableCell>
                </TableRow>
              ) : null}
              {!loading && filtered.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={7}>
                    <EmptyState title="No members match the current filters" />
                  </TableCell>
                </TableRow>
              ) : null}
              {filtered.length > 0 ? filtered.map((member) => (
                <TableRow key={member.id} className={selectedIds.has(member.id) ? "bg-sky-500/5" : "hover:bg-muted/10"}>
                  <TableCell className="pl-4 align-middle py-3.5">
                    <button
                      type="button"
                      onClick={() => toggleSelect(member)}
                      aria-label={selectedIds.has(member.id) ? `Deselect ${member.firstName} ${member.lastName}` : `Select ${member.firstName} ${member.lastName}`}
                      className="-m-2 flex items-center justify-center rounded p-2 text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40"
                      disabled={!canSelectMember(member)}
                    >
                      {selectedIds.has(member.id) ? <CheckSquare className="size-4 text-primary" /> : <Square className="size-4" />}
                    </button>
                  </TableCell>
                  <TableCell className="whitespace-normal align-top py-3.5">
                    <div className="flex items-center gap-3">
                      <div className="flex size-9 shrink-0 items-center justify-center rounded-full bg-sky-500/10 text-xs font-semibold text-sky-700 dark:text-sky-300">
                        {getMemberInitials(member)}
                      </div>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="font-medium">{member.firstName} {member.lastName}</p>
                          {member.id === currentUserId ? <Badge variant="outline" className="h-5 bg-sky-500/10 px-1.5 text-[10px] text-sky-600 dark:text-sky-400">You</Badge> : null}
                        </div>
                        <p className="mt-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere] xl:truncate">
                          <span className="xl:truncate">{member.email}</span>
                        </p>
                        {member.jobTitle ? <p className="mt-1 truncate text-[11px] text-muted-foreground/80">{member.jobTitle}</p> : null}
                      </div>
                    </div>
                  </TableCell>
                  <TableCell className="align-middle py-3.5"><RoleBadge role={member.role} /></TableCell>
                  <TableCell className="hidden align-middle py-3.5 xl:table-cell">
                    <span className="font-mono text-xs text-muted-foreground">{member.username ? `@${member.username}` : "--"}</span>
                  </TableCell>
                  <TableCell className="hidden align-middle py-3.5 xl:table-cell">
                    <span className="text-sm text-muted-foreground">{member.department ?? "Unassigned"}</span>
                  </TableCell>
                  <TableCell className="hidden align-middle py-3.5 xl:table-cell">
                    <time dateTime={member.createdAt} className="text-xs text-muted-foreground">
                      {formatMemberDate(member.createdAt)}
                    </time>
                  </TableCell>
                  <TableCell className="align-middle py-3.5 pr-2 text-right md:pr-6">
                    <div className="flex justify-end gap-1">
                      <Button variant="ghost" size="icon-sm" aria-label={`Edit ${member.firstName} ${member.lastName}`} title="Edit member" onClick={() => openEdit(member)} disabled={!canSelectMember(member)}>
                        <Pencil className="size-4" />
                      </Button>
                      <Button variant="ghost" size="icon-sm" aria-label={`Delete ${member.firstName} ${member.lastName}`} title="Delete member" onClick={() => openDeleteConfirmation([member.id])} disabled={saving || !canSelectMember(member)}>
                        <Trash2 className="size-4 text-destructive" />
                      </Button>
                    </div>
                  </TableCell>
                </TableRow>
              )) : null}
            </TableBody>
          </Table>
          </div>
        </CardContent>
      </Card>

      <CreateMemberDialog
        open={createOpen}
        form={createForm}
        saving={saving}
        onOpenChange={setCreateOpen}
        onChange={setCreateForm}
        actorRole={currentUserRole}
        onSubmit={() => void createMember()}
        error={dialogError}
      />

      <Dialog open={Boolean(editingMember)} onOpenChange={(open) => !open && setEditingMember(null)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Edit member</DialogTitle>
            <DialogDescription>Update account details{canManageMembers ? " and workspace access" : ""}.</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-4">
            <Field label="Username">
              <Input value={editForm.username} onChange={(event) => setEditForm((current) => ({ ...current, username: event.target.value }))} placeholder="operator-name" />
            </Field>
            <Field label="Email">
              <Input type="email" value={editForm.email} onChange={(event) => setEditForm((current) => ({ ...current, email: event.target.value }))} />
            </Field>
            {canManageMembers ? (
              <Field label="Access">
                <Select
                  value={editForm.role}
                  onValueChange={(value) => {
                    if (USER_ROLES.includes(value as MemberRole) && canAssignRole(currentUserRole, value as MemberRole)) {
                      setEditForm((current) => ({ ...current, role: value as MemberRole }));
                    }
                  }}
                >
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {USER_ROLES.filter(
                      (role) => role === editForm.role || canAssignRole(currentUserRole, role)
                    ).map((role) => (
                      <SelectItem
                        key={role}
                        value={role}
                        disabled={role === editForm.role && !canAssignRole(currentUserRole, role)}
                      >
                        {ROLE_LABELS[role]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">Managers can manage operators and viewers. Infrastructure and backup access remain admin-only.</p>
              </Field>
            ) : null}
          </div>
          <FormAlert message={dialogError} />
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditingMember(null)}>Cancel</Button>
            <Button onClick={() => void saveMember()} disabled={saving}>{saving ? "Saving..." : "Save changes"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={deleteTargetIds.length > 0} onOpenChange={(open) => !open && closeDeleteConfirmation()}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Delete member{deleteTargets.length === 1 ? "" : "s"}?</DialogTitle>
            <DialogDescription>
              This action removes the selected account{deleteTargets.length === 1 ? "" : "s"} from this workspace. Shared workspace data is preserved.
              {deleteIncludesCurrentUser ? " Your current session will be closed immediately after deletion." : ""}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3 rounded-md bg-destructive/10 p-4">
            <p className="text-sm font-medium text-destructive">Please confirm before continuing.</p>
            <div className="flex flex-col gap-2 text-sm text-muted-foreground">
              {deleteTargets.map((member) => (
                <div key={member.id} className="flex min-w-0 flex-col gap-1 rounded-md bg-background/30 px-3 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                  <span className="font-medium text-foreground">
                    {member.firstName} {member.lastName}
                    {member.id === currentUserId ? " (you)" : ""}
                  </span>
                  <span className="min-w-0 text-xs [overflow-wrap:anywhere]">{member.email}</span>
                </div>
              ))}
            </div>
          </div>
          <FormAlert message={dialogError} />
          <DialogFooter>
            <Button variant="outline" onClick={closeDeleteConfirmation} disabled={saving}>Cancel</Button>
            <Button variant="destructive" onClick={() => void deleteMembersByIds(deleteTargetIds)} disabled={saving}>
              {saving ? "Deleting..." : `Delete ${deleteTargets.length === 1 ? "member" : "members"}`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function CreateMemberDialog({
  open,
  form,
  saving,
  onOpenChange,
  onChange,
  actorRole,
  onSubmit,
  error,
}: {
  open: boolean;
  form: CreateMemberForm;
  saving: boolean;
  onOpenChange: (open: boolean) => void;
  onChange: (form: CreateMemberForm) => void;
  actorRole: MemberRole;
  onSubmit: () => void;
  error: string | null;
}) {
  function updateField(field: keyof CreateMemberForm, value: string) {
    onChange({ ...form, [field]: value });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Add member</DialogTitle>
          <DialogDescription>Create an account and assign its workspace role.</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit();
          }}
        >
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="First name">
            <Input required minLength={2} value={form.firstName} onChange={(event) => updateField("firstName", event.target.value)} />
          </Field>
          <Field label="Last name">
            <Input required minLength={2} value={form.lastName} onChange={(event) => updateField("lastName", event.target.value)} />
          </Field>
          <Field label="Username">
            <Input
              value={form.username}
              onChange={(event) => updateField("username", event.target.value)}
              placeholder="operator.name"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
          </Field>
          <Field label="Email">
            <Input type="email" required value={form.email} onChange={(event) => updateField("email", event.target.value)} />
          </Field>
          <Field label="Department">
            <Input value={form.department} onChange={(event) => updateField("department", event.target.value)} />
          </Field>
          <Field label="Access">
            <Select value={form.role} onValueChange={(value) => updateField("role", String(value))}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                {USER_ROLES.filter((role) => canAssignRole(actorRole, role)).map((role) => (
                  <SelectItem key={role} value={role}>{ROLE_LABELS[role]}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Password">
            <Input type="password" required minLength={12} maxLength={128} autoComplete="new-password" value={form.password} onChange={(event) => updateField("password", event.target.value)} />
          </Field>
          <Field label="Confirm password">
            <Input type="password" required minLength={12} maxLength={128} autoComplete="new-password" value={form.confirmPassword} onChange={(event) => updateField("confirmPassword", event.target.value)} />
          </Field>
          <p className="text-xs text-muted-foreground sm:col-span-2">
            At least 12 characters, with an uppercase and a lowercase letter, a number and a special character.
          </p>
        </div>
        <FormAlert message={error} />
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={saving}>Cancel</Button>
          <Button type="submit" disabled={saving}>{saving ? "Creating..." : "Create member"}</Button>
        </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}


function RoleBadge({ role }: { role: MemberRole }) {
  const roleStyles: Record<MemberRole, string> = {
    admin: "bg-violet-500/10 text-violet-700 dark:text-violet-300",
    manager: "bg-sky-500/10 text-sky-700 dark:text-sky-300",
    operator: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
    viewer: "bg-muted/30 text-muted-foreground",
  };
  return (
    <Badge
      variant="outline"
      className={roleStyles[role]}
    >
      {ROLE_LABELS[role]}
    </Badge>
  );
}

function RoleFilterButton({
  active,
  children,
  onClick,
}: {
  active: boolean;
  children: React.ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={`shrink-0 rounded-md px-2.5 py-2 text-xs leading-none font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
        active ? "bg-background text-foreground" : "text-muted-foreground hover:text-foreground"
      }`}
    >
      {children}
    </button>
  );
}

function getMemberInitials(member: MemberRecord) {
  const initials = `${member.firstName.charAt(0)}${member.lastName.charAt(0)}`.trim();
  return initials.toUpperCase() || "?";
}

function formatMemberDate(value: string) {
  return formatPanelDateTime(value, { month: "short", day: "numeric", year: "numeric" });
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-2">
      <Label>{label}</Label>
      {children}
    </div>
  );
}

function sortMembers(members: MemberRecord[]) {
  return [...members].sort((a, b) => {
    const nameA = `${a.firstName} ${a.lastName}`.toLowerCase();
    const nameB = `${b.firstName} ${b.lastName}`.toLowerCase();
    return nameA.localeCompare(nameB);
  });
}
