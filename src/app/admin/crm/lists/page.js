"use client";

import { useState, useEffect, useCallback } from "react";
import { useRouter } from "next/navigation";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Plus,
  Loader2,
  List as ListIcon,
  Trash2,
  Edit,
  Users,
  Eye,
  X,
  Sparkles,
} from "lucide-react";
import AdminPageHeader from "@/components/AdminPageHeader";
import ConfirmDialog from "@/components/ui/confirm-dialog";
import { useAuth } from "@/contexts/auth-context";
import { toast } from "react-hot-toast";
import { toastError } from "@/lib/toast-error";

const EMPTY_FORM = {
  name: "",
  description: "",
  color: "",
  is_smart: false,
  rules: [],
  matchMode: "all",
};

const SMART_FIELDS = [
  { value: "type", label: "Type" },
  { value: "status", label: "Status" },
  { value: "source", label: "Source" },
  { value: "email", label: "Email" },
  { value: "phone", label: "Phone" },
  { value: "company", label: "Company" },
  { value: "score", label: "Score" },
  { value: "tags", label: "Tags" },
];

const SMART_OPERATORS = [
  "equals", "not_equals", "contains", "not_contains", "in", "not_in",
  "gt", "gte", "lt", "lte", "is_set", "is_not_set", "tag_contains", "tag_not_contains",
];

const EMPTY_RULE = { field: "status", operator: "equals", value: "" };

export default function ListsPage() {
  const router = useRouter();
  const { activeClient, user, isLoading: authLoading } = useAuth();
  const [lists, setLists] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [formOpen, setFormOpen] = useState(false);
  const [editingList, setEditingList] = useState(null);
  const [formData, setFormData] = useState(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [viewingList, setViewingList] = useState(null);
  const [viewingContacts, setViewingContacts] = useState([]);
  const [viewingLoading, setViewingLoading] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [listToDelete, setListToDelete] = useState(null);
  const [deleteLoading, setDeleteLoading] = useState(false);

  const fetchLists = useCallback(async () => {
    if (!activeClient) return;
    setIsLoading(true);
    try {
      const res = await fetch("/api/v1/crm/lists");
      if (!res.ok) throw new Error("Failed to fetch lists");
      const { data } = await res.json();
      setLists(data || []);
    } catch (err) {
      toastError(err, "Failed to fetch lists");
    } finally {
      setIsLoading(false);
    }
  }, [activeClient]);

  useEffect(() => {
    if (!authLoading) {
      if (!user) {
        router.push("/login");
      } else if (activeClient) {
        fetchLists();
      }
    }
  }, [authLoading, user, activeClient, router, fetchLists]);

  const handleViewContacts = async (list) => {
    setViewingList(list);
    setViewingLoading(true);
    try {
      const res = await fetch(`/api/v1/crm/lists/${list.id}/contacts`);
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || "Failed to load contacts");
      setViewingContacts(json.data || []);
    } catch (err) {
      toastError(err, "Failed to load contacts");
      setViewingContacts([]);
    } finally {
      setViewingLoading(false);
    }
  };

  const handleCreate = () => {
    setEditingList(null);
    setFormData(EMPTY_FORM);
    setFormOpen(true);
  };

  const handleEdit = (list) => {
    setEditingList(list);
    setFormData({
      name: list.name || "",
      description: list.description || "",
      color: list.color || "",
      is_smart: Boolean(list.is_smart),
      rules: list.filters?.rules || [],
      matchMode: list.filters?.matchMode || "all",
    });
    setFormOpen(true);
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!formData.name) {
      toast.error("Name is required");
      return;
    }

    setSaving(true);
    try {
      const url = editingList ? `/api/v1/crm/lists/${editingList.id}` : "/api/v1/crm/lists";
      const method = editingList ? "PUT" : "POST";

      const payload = {
        name: formData.name,
        description: formData.description,
        color: formData.color,
        is_smart: formData.is_smart,
        ...(formData.is_smart
          ? { filters: { rules: formData.rules, matchMode: formData.matchMode } }
          : {}),
      };

      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to save list");
      }

      toast.success(editingList ? "List updated" : "List created");
      setFormOpen(false);
      setEditingList(null);
      fetchLists();
    } catch (err) {
      toastError(err, "Failed to save list");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!listToDelete) return;
    setDeleteLoading(true);
    try {
      const res = await fetch(`/api/v1/crm/lists/${listToDelete.id}`, {
        method: "DELETE",
      });
      if (!res.ok) throw new Error("Failed to delete list");
      toast.success("List deleted");
      setDeleteDialogOpen(false);
      setListToDelete(null);
      fetchLists();
    } catch (err) {
      toastError(err, "Failed to delete list");
    } finally {
      setDeleteLoading(false);
    }
  };

  return (
    <div className="space-y-6">
      <AdminPageHeader
        title="Contact Lists"
        description="Organize contacts into segmented lists"
        actionLabel="New List"
        actionIcon={<Plus className="h-4 w-4" />}
        onAction={handleCreate}
      />

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ListIcon className="h-5 w-5" />
            Lists ({lists.length})
          </CardTitle>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="flex justify-center py-12">
              <Loader2 className="h-8 w-8 animate-spin text-muted-foreground" />
            </div>
          ) : lists.length === 0 ? (
            <div className="text-center py-12 text-muted-foreground">
              No lists found. Create one to get started.
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {lists.map((list) => (
                <Card key={list.id} className="hover:shadow-md transition-shadow">
                  <CardContent className="pt-6">
                    <div className="flex items-start justify-between mb-2">
                      <div className="flex items-center gap-2">
                        {list.color && (
                          <div
                            className="w-4 h-4 rounded-full"
                            style={{ backgroundColor: list.color }}
                          />
                        )}
                        <h3 className="font-medium">{list.name}</h3>
                      </div>
                      <div className="flex items-center gap-1">
                        {list.is_smart && (
                          <Badge className="bg-purple-100 text-purple-800 flex items-center gap-1">
                            <Sparkles className="h-3 w-3" />
                            Smart
                          </Badge>
                        )}
                        <Badge variant="secondary" className="flex items-center gap-1">
                          <Users className="h-3 w-3" />
                          {list.member_count}
                        </Badge>
                      </div>
                    </div>
                    {list.description && (
                      <p className="text-sm text-muted-foreground mb-3 line-clamp-2">
                        {list.description}
                      </p>
                    )}
                    <div className="flex gap-1 mt-2">
                      <Button size="sm" variant="outline" onClick={() => handleViewContacts(list)}>
                        <Eye className="h-3.5 w-3.5 mr-1" />
                        View
                      </Button>
                      <Button size="sm" variant="outline" onClick={() => handleEdit(list)}>
                        <Edit className="h-3.5 w-3.5 mr-1" />
                        Edit
                      </Button>
                      <Button
                        size="icon"
                        variant="ghost"
                        onClick={() => {
                          setListToDelete(list);
                          setDeleteDialogOpen(true);
                        }}
                      >
                        <Trash2 className="h-4 w-4 text-destructive" />
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog open={formOpen} onOpenChange={setFormOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>{editingList ? "Edit List" : "New List"}</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleSubmit} className="space-y-4">
            <div>
              <Label htmlFor="name">Name *</Label>
              <Input
                id="name"
                name="name"
                value={formData.name}
                onChange={(e) => setFormData((p) => ({ ...p, name: e.target.value }))}
                placeholder="VIP Customers"
              />
            </div>
            <div>
              <Label htmlFor="description">Description</Label>
              <Textarea
                id="description"
                name="description"
                value={formData.description}
                onChange={(e) => setFormData((p) => ({ ...p, description: e.target.value }))}
                rows={2}
                placeholder="High-value customers for targeted campaigns"
              />
            </div>
            <div>
              <Label htmlFor="color">Color (hex)</Label>
              <Input
                id="color"
                name="color"
                value={formData.color}
                onChange={(e) => setFormData((p) => ({ ...p, color: e.target.value }))}
                placeholder="#3b82f6"
              />
            </div>
            <div className="border rounded-md p-3 space-y-3">
              <label className="flex items-center gap-2 text-sm font-medium">
                <input
                  type="checkbox"
                  checked={formData.is_smart}
                  onChange={(e) => setFormData((p) => ({ ...p, is_smart: e.target.checked }))}
                  className="h-4 w-4"
                />
                <Sparkles className="h-4 w-4 text-purple-500" />
                Smart list — membership updates automatically from rules
              </label>

              {formData.is_smart && (
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <Select
                      value={formData.matchMode}
                      onValueChange={(v) => setFormData((p) => ({ ...p, matchMode: v }))}
                    >
                      <SelectTrigger className="w-36 h-8"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">Match ALL rules</SelectItem>
                        <SelectItem value="any">Match ANY rule</SelectItem>
                      </SelectContent>
                    </Select>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setFormData((p) => ({ ...p, rules: [...p.rules, { ...EMPTY_RULE }] }))}
                    >
                      <Plus className="h-3 w-3 mr-1" /> Rule
                    </Button>
                  </div>

                  {formData.rules.length === 0 && (
                    <p className="text-xs text-muted-foreground">Add at least one rule — e.g. status equals Qualified.</p>
                  )}

                  {formData.rules.map((rule, index) => (
                    <div key={index} className="flex items-center gap-2">
                      <Select
                        value={rule.field}
                        onValueChange={(v) => {
                          const rules = [...formData.rules];
                          rules[index] = { ...rule, field: v };
                          setFormData((p) => ({ ...p, rules }));
                        }}
                      >
                        <SelectTrigger className="w-28 h-8"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          {SMART_FIELDS.map((f) => <SelectItem key={f.value} value={f.value}>{f.label}</SelectItem>)}
                        </SelectContent>
                      </Select>
                      <Select
                        value={rule.operator}
                        onValueChange={(v) => {
                          const rules = [...formData.rules];
                          rules[index] = { ...rule, operator: v };
                          setFormData((p) => ({ ...p, rules }));
                        }}
                      >
                        <SelectTrigger className="w-32 h-8"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          {SMART_OPERATORS.map((op) => <SelectItem key={op} value={op}>{op}</SelectItem>)}
                        </SelectContent>
                      </Select>
                      {!["is_set", "is_not_set"].includes(rule.operator) && (
                        <Input
                          className="h-8"
                          value={rule.value ?? ""}
                          placeholder="value"
                          onChange={(e) => {
                            const rules = [...formData.rules];
                            rules[index] = { ...rule, value: e.target.value };
                            setFormData((p) => ({ ...p, rules }));
                          }}
                        />
                      )}
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => setFormData((p) => ({ ...p, rules: p.rules.filter((_, i) => i !== index) }))}
                      >
                        <X className="h-4 w-4" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setFormOpen(false)} disabled={saving}>
                Cancel
              </Button>
              <Button type="submit" disabled={saving}>
                {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                {editingList ? "Save Changes" : "Create List"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(viewingList)} onOpenChange={() => setViewingList(null)}>
        <DialogContent className="max-w-2xl max-h-[80vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {viewingList?.name} — contacts
              {viewingList?.is_smart && <Badge className="ml-2 bg-purple-100 text-purple-800">smart, evaluated live</Badge>}
            </DialogTitle>
          </DialogHeader>
          {viewingLoading ? (
            <div className="flex justify-center py-8"><Loader2 className="h-6 w-6 animate-spin text-muted-foreground" /></div>
          ) : viewingContacts.length === 0 ? (
            <p className="text-sm text-muted-foreground py-4">No contacts match right now.</p>
          ) : (
            <div className="space-y-1">
              {viewingContacts.map((c) => (
                <div key={c.id} className="flex items-center gap-3 text-sm border-b py-1.5">
                  <span className="font-medium">{[c.first_name, c.last_name].filter(Boolean).join(" ") || c.email || c.phone}</span>
                  {c.email && <span className="text-xs text-muted-foreground">{c.email}</span>}
                  {c.phone && <span className="text-xs text-muted-foreground">{c.phone}</span>}
                  <Badge variant="outline" className="text-xs">{c.status}</Badge>
                  <Badge variant="secondary" className="text-xs">score {c.score}</Badge>
                </div>
              ))}
            </div>
          )}
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={deleteDialogOpen}
        onOpenChange={setDeleteDialogOpen}
        title="Delete List"
        description={`Are you sure you want to delete "${listToDelete?.name}"? Contacts will remain, only the list grouping will be removed.`}
        onConfirm={handleDelete}
        loading={deleteLoading}
      />
    </div>
  );
}
