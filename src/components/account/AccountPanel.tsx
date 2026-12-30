import { useEffect, useState } from "react";
import { Loading } from "@/components/Loading";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { LogOut, MapPin, Pencil, Plus, Star, Trash2 } from "lucide-react";
import { toast } from "sonner";
import type { User } from "@supabase/supabase-js";
import {
  createAddress,
  deleteAddress,
  fetchAddresses,
  fetchProfile,
  lookupCep,
  onlyDigits,
  saveProfile,
  setDefaultAddress,
  updateAddress,
  validateAddress,
  validateProfile,
  type Address,
  type AddressInput,
} from "@/lib/account";
import { useAuth } from "@/lib/auth";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Subscriptions } from "./Subscriptions";
import { Loyalty } from "./Loyalty";
import { Notifications } from "./Notifications";
import { SecurityPrivacy } from "./SecurityPrivacy";

const input =
  "mt-1 h-10 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus:border-primary aria-[invalid=true]:border-destructive";
const btn =
  "inline-flex h-10 items-center justify-center gap-1.5 rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground hover:bg-primary-dark disabled:opacity-60";

const formatCep = (c: string) => c.replace(/^(\d{5})(\d{3})$/, "$1-$2");

export function AccountPanel({ user }: { user: User }) {
  const { signOut } = useAuth();
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-foreground">Minha conta</h1>
          <p className="text-sm text-muted-foreground">{user.email}</p>
        </div>
        <button
          onClick={async () => {
            await signOut();
            toast.success("Você saiu da sua conta.");
          }}
          className="inline-flex items-center gap-1.5 rounded-lg border border-input px-3 py-2 text-sm font-semibold hover:bg-accent"
        >
          <LogOut className="size-4" /> Sair
        </button>
      </div>
      <Tabs defaultValue="dados">
        <TabsList className="flex h-auto w-full flex-wrap justify-start">
          <TabsTrigger value="dados">Dados e endereços</TabsTrigger>
          <TabsTrigger value="recorrencias">Recorrências</TabsTrigger>
          <TabsTrigger value="pontos">Pontos</TabsTrigger>
          <TabsTrigger value="notificacoes">Notificações</TabsTrigger>
          <TabsTrigger value="seguranca">Segurança e dados</TabsTrigger>
        </TabsList>
        <TabsContent value="dados" className="space-y-6">
          <ProfileCard userId={user.id} />
          <AddressBook userId={user.id} />
        </TabsContent>
        <TabsContent value="recorrencias">
          <Subscriptions userId={user.id} />
        </TabsContent>
        <TabsContent value="pontos">
          <Loyalty userId={user.id} />
        </TabsContent>
        <TabsContent value="notificacoes">
          <Notifications userId={user.id} />
        </TabsContent>
        <TabsContent value="seguranca">
          <SecurityPrivacy userId={user.id} email={user.email ?? ""} />
        </TabsContent>
      </Tabs>
    </div>
  );
}

function ProfileCard({ userId }: { userId: string }) {
  const qc = useQueryClient();
  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ["profile", userId],
    queryFn: () => fetchProfile(userId),
  });
  const [form, setForm] = useState({ full_name: "", phone: "" });
  const [tried, setTried] = useState(false);
  useEffect(() => {
    if (data) setForm({ full_name: data.full_name ?? "", phone: data.phone ?? "" });
  }, [data]);
  const errors = validateProfile(form);
  const save = useMutation({
    mutationFn: () => saveProfile(userId, form),
    onSuccess: () => {
      toast.success("Dados salvos.");
      qc.invalidateQueries({ queryKey: ["profile", userId] });
    },
    onError: () => toast.error("Não foi possível salvar. Tente novamente."),
  });

  return (
    <section className="rounded-2xl border border-border bg-card p-6">
      <h2 className="font-bold text-foreground">Meus dados</h2>
      {isLoading ? (
        <Loading className="mt-3" />
      ) : isError ? (
        <div
          role="alert"
          className="mt-4 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm"
        >
          <p className="font-semibold">Não foi possível carregar seus dados.</p>
          <p className="mt-1 text-muted-foreground">
            Para não salvar por cima do cadastro, o formulário fica bloqueado até carregar.
          </p>
          <button type="button" className={`${btn} mt-3`} onClick={() => void refetch()}>
            Tentar de novo
          </button>
        </div>
      ) : (
        <form
          className="mt-4 grid gap-3 sm:grid-cols-2"
          onSubmit={(e) => {
            e.preventDefault();
            setTried(true);
            if (Object.keys(errors).length === 0) save.mutate();
          }}
        >
          <label className="text-xs font-medium">
            Nome completo
            <input
              value={form.full_name}
              maxLength={120}
              onChange={(e) => setForm((f) => ({ ...f, full_name: e.target.value }))}
              aria-invalid={tried && !!errors.full_name}
              className={input}
            />
            {tried && errors.full_name && (
              <span className="animate-mm-in text-destructive">{errors.full_name}</span>
            )}
          </label>
          <label className="text-xs font-medium">
            Telefone / WhatsApp
            <input
              value={form.phone}
              inputMode="tel"
              maxLength={16}
              placeholder="(11) 90000-0000"
              onChange={(e) => setForm((f) => ({ ...f, phone: e.target.value }))}
              aria-invalid={tried && !!errors.phone}
              className={input}
            />
            {tried && errors.phone && (
              <span className="animate-mm-in text-destructive">{errors.phone}</span>
            )}
          </label>
          <div className="sm:col-span-2">
            <button disabled={save.isPending} className={btn}>
              {save.isPending ? "Salvando..." : "Salvar dados"}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

const emptyAddress: AddressInput = {
  label: "Casa",
  cep: "",
  street: "",
  number: "",
  complement: "",
  district: "",
  city: "",
  state: "SP",
};

function AddressBook({ userId }: { userId: string }) {
  const qc = useQueryClient();
  const {
    data: list = [],
    isLoading,
    isError,
    refetch,
  } = useQuery({
    queryKey: ["addresses", userId],
    queryFn: fetchAddresses,
  });
  const [editing, setEditing] = useState<Address | "new" | null>(null);
  const refresh = () => qc.invalidateQueries({ queryKey: ["addresses", userId] });

  const remove = useMutation({
    mutationFn: deleteAddress,
    onSuccess: () => {
      toast.success("Endereço removido.");
      refresh();
    },
    onError: () => toast.error("Não foi possível remover."),
  });
  const makeDefault = useMutation({
    mutationFn: (id: string) => setDefaultAddress(userId, id),
    onSuccess: refresh,
    onError: () => toast.error("Não foi possível definir como principal."),
  });

  return (
    <section className="rounded-2xl border border-border bg-card p-6">
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 font-bold text-foreground">
          <MapPin className="size-5 text-primary" /> Endereços de entrega
        </h2>
        {editing === null && !isError && (
          <button
            onClick={() => setEditing("new")}
            className="inline-flex items-center gap-1 text-sm font-semibold text-primary"
          >
            <Plus className="size-4" /> Novo endereço
          </button>
        )}
      </div>

      {isError ? (
        <div
          role="alert"
          className="mt-4 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm"
        >
          <p className="font-semibold">Não foi possível carregar seus endereços.</p>
          <p className="mt-1 text-muted-foreground">
            Para não duplicar cadastro, criar/editar fica bloqueado até carregar.
          </p>
          <button type="button" className={`${btn} mt-3`} onClick={() => void refetch()}>
            Tentar de novo
          </button>
        </div>
      ) : editing !== null ? (
        <AddressForm
          userId={userId}
          initial={editing === "new" ? null : editing}
          isFirst={list.length === 0}
          onDone={() => {
            setEditing(null);
            refresh();
          }}
          onCancel={() => setEditing(null)}
        />
      ) : null}

      {isLoading ? (
        <Loading className="mt-3" />
      ) : isError ? null : list.length === 0 && editing === null ? (
        <p className="mt-3 text-sm text-muted-foreground">
          Nenhum endereço salvo. Cadastre um para agilizar seus próximos pedidos.
        </p>
      ) : (
        <ul className="mt-4 space-y-3">
          {list.map((a) => (
            <li key={a.id} className="rounded-xl border border-border p-4 text-sm">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <p className="font-semibold text-foreground">
                    {a.label}
                    {a.is_default && (
                      <span className="ml-2 rounded-full bg-primary px-2 py-0.5 text-[10px] font-bold text-primary-foreground">
                        Principal
                      </span>
                    )}
                  </p>
                  <p className="mt-1 text-muted-foreground">
                    {a.street}, {a.number}
                    {a.complement ? ` - ${a.complement}` : ""} · {a.district}
                    <br />
                    {a.city}/{a.state} · CEP {formatCep(a.cep)}
                  </p>
                </div>
                <div className="flex gap-1">
                  {!a.is_default && (
                    <button
                      onClick={() => makeDefault.mutate(a.id)}
                      className="rounded-md p-2 hover:bg-accent"
                      aria-label={`Tornar ${a.label} o endereço principal`}
                      title="Tornar principal"
                    >
                      <Star className="size-4" />
                    </button>
                  )}
                  <button
                    onClick={() => setEditing(a)}
                    className="rounded-md p-2 hover:bg-accent"
                    aria-label={`Editar ${a.label}`}
                  >
                    <Pencil className="size-4" />
                  </button>
                  <button
                    onClick={() => {
                      if (window.confirm(`Remover o endereço "${a.label}"?`)) remove.mutate(a.id);
                    }}
                    className="rounded-md p-2 text-destructive hover:bg-accent"
                    aria-label={`Remover ${a.label}`}
                  >
                    <Trash2 className="size-4" />
                  </button>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function AddressForm({
  userId,
  initial,
  isFirst,
  onDone,
  onCancel,
}: {
  userId: string;
  initial: Address | null;
  isFirst: boolean;
  onDone: () => void;
  onCancel: () => void;
}) {
  const [form, setForm] = useState<AddressInput>(
    initial ? { ...initial, complement: initial.complement ?? "" } : emptyAddress,
  );
  const [makeDefault, setMakeDefault] = useState(isFirst);
  const [tried, setTried] = useState(false);
  const errors = validateAddress(form);

  const save = useMutation({
    mutationFn: () =>
      initial ? updateAddress(initial.id, form) : createAddress(userId, form, makeDefault),
    onSuccess: () => {
      toast.success(initial ? "Endereço atualizado." : "Endereço salvo.");
      onDone();
    },
    onError: () => toast.error("Não foi possível salvar o endereço. Confira os campos."),
  });

  const set = (k: keyof AddressInput) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));

  const onCep = async (v: string) => {
    setForm((f) => ({ ...f, cep: v }));
    if (onlyDigits(v).length === 8) {
      const r = await lookupCep(v);
      if (r)
        setForm((f) => ({
          ...f,
          street: r.street || f.street,
          district: r.district || f.district,
          city: r.city || f.city,
          state: r.state || f.state,
        }));
    }
  };

  const field = (
    k: keyof AddressInput,
    label: string,
    extra: React.InputHTMLAttributes<HTMLInputElement> = {},
    cls = "",
  ) => (
    <label className={`text-xs font-medium ${cls}`}>
      {label}
      <input
        value={form[k] ?? ""}
        onChange={set(k)}
        aria-invalid={tried && !!errors[k]}
        className={input}
        {...extra}
      />
      {tried && errors[k] && <span className="animate-mm-in text-destructive">{errors[k]}</span>}
    </label>
  );

  return (
    <form
      className="mt-4 grid gap-3 rounded-xl border border-border bg-background p-4 sm:grid-cols-6"
      onSubmit={(e) => {
        e.preventDefault();
        setTried(true);
        if (Object.keys(errors).length === 0) save.mutate();
      }}
    >
      {field(
        "label",
        "Nome do endereço",
        { maxLength: 40, placeholder: "Casa, Trabalho..." },
        "sm:col-span-3",
      )}
      <label className="text-xs font-medium sm:col-span-3">
        CEP
        <input
          value={form.cep}
          inputMode="numeric"
          maxLength={9}
          onChange={(e) => onCep(e.target.value)}
          aria-invalid={tried && !!errors.cep}
          className={input}
        />
        {tried && errors.cep && (
          <span className="animate-mm-in text-destructive">{errors.cep}</span>
        )}
      </label>
      {field("street", "Rua", { maxLength: 160 }, "sm:col-span-4")}
      {field("number", "Número", { maxLength: 20 }, "sm:col-span-2")}
      {field("complement", "Complemento (opcional)", { maxLength: 80 }, "sm:col-span-3")}
      {field("district", "Bairro", { maxLength: 80 }, "sm:col-span-3")}
      {field("city", "Cidade", { maxLength: 80 }, "sm:col-span-4")}
      {field("state", "UF", { maxLength: 2 }, "sm:col-span-2")}
      {!initial && !isFirst && (
        <label className="flex items-center gap-2 text-sm sm:col-span-6">
          <input
            type="checkbox"
            checked={makeDefault}
            onChange={(e) => setMakeDefault(e.target.checked)}
          />
          Usar como endereço principal
        </label>
      )}
      <div className="flex gap-2 sm:col-span-6">
        <button disabled={save.isPending} className={btn}>
          {save.isPending ? "Salvando..." : "Salvar endereço"}
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="h-10 rounded-lg border border-input px-4 text-sm font-semibold hover:bg-accent"
        >
          Cancelar
        </button>
      </div>
    </form>
  );
}
