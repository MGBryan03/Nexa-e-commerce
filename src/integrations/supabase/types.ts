export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "14.18"
  }
  public: {
    Tables: {
      addresses: {
        Row: {
          cep: string
          city: string
          complement: string | null
          created_at: string
          district: string
          id: string
          is_default: boolean
          label: string
          number: string
          state: string
          street: string
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          cep: string
          city: string
          complement?: string | null
          created_at?: string
          district: string
          id?: string
          is_default?: boolean
          label?: string
          number: string
          state: string
          street: string
          updated_at?: string
          user_id: string
        }
        Update: {
          cep?: string
          city?: string
          complement?: string | null
          created_at?: string
          district?: string
          id?: string
          is_default?: boolean
          label?: string
          number?: string
          state?: string
          street?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "addresses_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      cart_items: {
        Row: {
          product_id: string
          qty: number
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          product_id: string
          qty: number
          updated_at?: string
          user_id: string
        }
        Update: {
          product_id?: string
          qty?: number
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "cart_items_product_id_fkey"
            columns: ["product_id"]
            isOneToOne: false
            referencedRelation: "products"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "cart_items_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      categories: {
        Row: {
          created_at: string
          emoji: string
          name: string
          slug: string
          sort_order: number
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          emoji: string
          name: string
          slug: string
          sort_order?: number
        }
        Update: {
          created_at?: string
          emoji?: string
          name?: string
          slug?: string
          sort_order?: number
        }
        Relationships: []
      }
      delivery_closures: {
        Row: {
          day: string
          reason: string
        }
        ComputedFields: never
        Insert: {
          day: string
          reason: string
        }
        Update: {
          day?: string
          reason?: string
        }
        Relationships: []
      }
      delivery_settings: {
        Row: {
          delivery_fee: number
          free_threshold: number | null
          id: boolean
          max_days_ahead: number
          min_lead_minutes: number
          min_order: number
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          delivery_fee?: number
          free_threshold?: number | null
          id?: boolean
          max_days_ahead?: number
          min_lead_minutes?: number
          min_order?: number
          updated_at?: string
        }
        Update: {
          delivery_fee?: number
          free_threshold?: number | null
          id?: boolean
          max_days_ahead?: number
          min_lead_minutes?: number
          min_order?: number
          updated_at?: string
        }
        Relationships: []
      }
      delivery_slots: {
        Row: {
          active: boolean
          capacity: number
          end_hour: number
          id: string
          label: string
          start_hour: number
          weekdays: number[]
        }
        ComputedFields: never
        Insert: {
          active?: boolean
          capacity?: number
          end_hour: number
          id: string
          label: string
          start_hour: number
          weekdays?: number[]
        }
        Update: {
          active?: boolean
          capacity?: number
          end_hour?: number
          id?: string
          label?: string
          start_hour?: number
          weekdays?: number[]
        }
        Relationships: []
      }
      delivery_zones: {
        Row: {
          active: boolean
          cep_end: string
          cep_start: string
          fee_override: number | null
          id: string
          name: string
        }
        ComputedFields: never
        Insert: {
          active?: boolean
          cep_end: string
          cep_start: string
          fee_override?: number | null
          id?: string
          name: string
        }
        Update: {
          active?: boolean
          cep_end?: string
          cep_start?: string
          fee_override?: number | null
          id?: string
          name?: string
        }
        Relationships: []
      }
      loyalty_transactions: {
        Row: {
          confirmed_at: string | null
          created_at: string
          description: string
          id: string
          kind: string
          order_ref: string | null
          points: number
          status: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          confirmed_at?: string | null
          created_at?: string
          description: string
          id?: string
          kind: string
          order_ref?: string | null
          points: number
          status?: string
          user_id: string
        }
        Update: {
          confirmed_at?: string | null
          created_at?: string
          description?: string
          id?: string
          kind?: string
          order_ref?: string | null
          points?: number
          status?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "loyalty_transactions_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      notification_preferences: {
        Row: {
          back_in_stock: boolean
          channel_email: boolean
          channel_whatsapp: boolean
          order_confirmed: boolean
          order_delivered: boolean
          order_out_for_delivery: boolean
          order_preparing: boolean
          recurring_reminder: boolean
          updated_at: string
          user_id: string
          whatsapp_consent_at: string | null
        }
        ComputedFields: never
        Insert: {
          back_in_stock?: boolean
          channel_email?: boolean
          channel_whatsapp?: boolean
          order_confirmed?: boolean
          order_delivered?: boolean
          order_out_for_delivery?: boolean
          order_preparing?: boolean
          recurring_reminder?: boolean
          updated_at?: string
          user_id: string
          whatsapp_consent_at?: string | null
        }
        Update: {
          back_in_stock?: boolean
          channel_email?: boolean
          channel_whatsapp?: boolean
          order_confirmed?: boolean
          order_delivered?: boolean
          order_out_for_delivery?: boolean
          order_preparing?: boolean
          recurring_reminder?: boolean
          updated_at?: string
          user_id?: string
          whatsapp_consent_at?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "notification_preferences_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: true
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      notifications: {
        Row: {
          body: string
          channel: string
          created_at: string
          delivery_status: string
          event: string
          id: string
          read_at: string | null
          title: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          body: string
          channel?: string
          created_at?: string
          delivery_status?: string
          event: string
          id?: string
          read_at?: string | null
          title: string
          user_id: string
        }
        Update: {
          body?: string
          channel?: string
          created_at?: string
          delivery_status?: string
          event?: string
          id?: string
          read_at?: string | null
          title?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "notifications_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      order_internal_notes: {
        Row: {
          notes: string
          order_id: string
          updated_at: string
          updated_by: string | null
        }
        ComputedFields: never
        Insert: {
          notes: string
          order_id: string
          updated_at?: string
          updated_by?: string | null
        }
        Update: {
          notes?: string
          order_id?: string
          updated_at?: string
          updated_by?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "order_internal_notes_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: true
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
        ]
      }
      order_items: {
        Row: {
          id: string
          order_id: string
          product_brand: string
          product_id: string
          product_name: string
          product_unit: string
          quantity: number
          subtotal: number
          unit_price: number
        }
        ComputedFields: never
        Insert: {
          id?: string
          order_id: string
          product_brand: string
          product_id: string
          product_name: string
          product_unit: string
          quantity: number
          subtotal: number
          unit_price: number
        }
        Update: {
          id?: string
          order_id?: string
          product_brand?: string
          product_id?: string
          product_name?: string
          product_unit?: string
          quantity?: number
          subtotal?: number
          unit_price?: number
        }
        Relationships: [
          {
            foreignKeyName: "order_items_order_id_fkey"
            columns: ["order_id"]
            isOneToOne: false
            referencedRelation: "orders"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "order_items_product_id_fkey"
            columns: ["product_id"]
            isOneToOne: false
            referencedRelation: "products"
            referencedColumns: ["id"]
          },
        ]
      }
      orders: {
        Row: {
          created_at: string
          customer_name: string
          customer_phone: string
          delivery_address: string
          delivery_date: string
          delivery_fee: number
          delivery_slot: string
          discount: number
          id: string
          idempotency_key: string
          internal_notes: string | null
          notes: string | null
          order_number: string
          payment_method: string | null
          status: string
          subtotal: number
          total: number
          updated_at: string
          user_id: string | null
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          customer_name: string
          customer_phone: string
          delivery_address: string
          delivery_date: string
          delivery_fee?: number
          delivery_slot: string
          discount?: number
          id?: string
          idempotency_key: string
          internal_notes?: string | null
          notes?: string | null
          order_number?: string
          payment_method?: string | null
          status?: string
          subtotal: number
          total: number
          updated_at?: string
          user_id?: string | null
        }
        Update: {
          created_at?: string
          customer_name?: string
          customer_phone?: string
          delivery_address?: string
          delivery_date?: string
          delivery_fee?: number
          delivery_slot?: string
          discount?: number
          id?: string
          idempotency_key?: string
          internal_notes?: string | null
          notes?: string | null
          order_number?: string
          payment_method?: string | null
          status?: string
          subtotal?: number
          total?: number
          updated_at?: string
          user_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "orders_delivery_slot_fkey"
            columns: ["delivery_slot"]
            isOneToOne: false
            referencedRelation: "delivery_slots"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "orders_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      pantry_items: {
        Row: {
          created_at: string
          product_id: string
          qty: number
          source: string
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          product_id: string
          qty?: number
          source?: string
          updated_at?: string
          user_id: string
        }
        Update: {
          created_at?: string
          product_id?: string
          qty?: number
          source?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "pantry_items_product_id_fkey"
            columns: ["product_id"]
            isOneToOne: false
            referencedRelation: "products"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "pantry_items_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      product_costs: {
        Row: {
          cost_price: number
          product_id: string
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          cost_price: number
          product_id: string
          updated_at?: string
        }
        Update: {
          cost_price?: number
          product_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "product_costs_product_id_fkey"
            columns: ["product_id"]
            isOneToOne: true
            referencedRelation: "products"
            referencedColumns: ["id"]
          },
        ]
      }
      products: {
        Row: {
          active: boolean
          allergens: string | null
          brand: string
          category_slug: string
          created_at: string
          description: string | null
          ean: string | null
          emoji: string
          featured: boolean
          gluten_free: boolean | null
          high_protein: boolean | null
          id: string
          image_url: string | null
          images: string[]
          ingredients: string | null
          lactose_free: boolean | null
          manufacturer: string | null
          min_stock: number | null
          name: string
          net_content: string | null
          notes: string | null
          nutrition: string | null
          old_price: number | null
          organic: boolean | null
          origin: string | null
          pack_qty: number | null
          price: number
          related_ids: string[]
          short_description: string | null
          sku: string | null
          slug: string | null
          status: string
          stock: number | null
          storage_info: string | null
          subcategory: string | null
          unit: string
          updated_at: string
          vegan: boolean | null
        }
        ComputedFields: never
        Insert: {
          active?: boolean
          allergens?: string | null
          brand: string
          category_slug: string
          created_at?: string
          description?: string | null
          ean?: string | null
          emoji: string
          featured?: boolean
          gluten_free?: boolean | null
          high_protein?: boolean | null
          id: string
          image_url?: string | null
          images?: string[]
          ingredients?: string | null
          lactose_free?: boolean | null
          manufacturer?: string | null
          min_stock?: number | null
          name: string
          net_content?: string | null
          notes?: string | null
          nutrition?: string | null
          old_price?: number | null
          organic?: boolean | null
          origin?: string | null
          pack_qty?: number | null
          price: number
          related_ids?: string[]
          short_description?: string | null
          sku?: string | null
          slug?: string | null
          status?: string
          stock?: number | null
          storage_info?: string | null
          subcategory?: string | null
          unit: string
          updated_at?: string
          vegan?: boolean | null
        }
        Update: {
          active?: boolean
          allergens?: string | null
          brand?: string
          category_slug?: string
          created_at?: string
          description?: string | null
          ean?: string | null
          emoji?: string
          featured?: boolean
          gluten_free?: boolean | null
          high_protein?: boolean | null
          id?: string
          image_url?: string | null
          images?: string[]
          ingredients?: string | null
          lactose_free?: boolean | null
          manufacturer?: string | null
          min_stock?: number | null
          name?: string
          net_content?: string | null
          notes?: string | null
          nutrition?: string | null
          old_price?: number | null
          organic?: boolean | null
          origin?: string | null
          pack_qty?: number | null
          price?: number
          related_ids?: string[]
          short_description?: string | null
          sku?: string | null
          slug?: string | null
          status?: string
          stock?: number | null
          storage_info?: string | null
          subcategory?: string | null
          unit?: string
          updated_at?: string
          vegan?: boolean | null
        }
        Relationships: [
          {
            foreignKeyName: "products_category_slug_fkey"
            columns: ["category_slug"]
            isOneToOne: false
            referencedRelation: "categories"
            referencedColumns: ["slug"]
          },
        ]
      }
      profiles: {
        Row: {
          created_at: string
          full_name: string | null
          id: string
          phone: string | null
          updated_at: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          full_name?: string | null
          id: string
          phone?: string | null
          updated_at?: string
        }
        Update: {
          created_at?: string
          full_name?: string | null
          id?: string
          phone?: string | null
          updated_at?: string
        }
        Relationships: []
      }
      subscription_events: {
        Row: {
          created_at: string
          details: NonNullable<Json>
          event: string
          id: string
          subscription_id: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          details?: NonNullable<Json>
          event: string
          id?: string
          subscription_id: string
          user_id: string
        }
        Update: {
          created_at?: string
          details?: NonNullable<Json>
          event?: string
          id?: string
          subscription_id?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "subscription_events_subscription_id_fkey"
            columns: ["subscription_id"]
            isOneToOne: false
            referencedRelation: "subscriptions"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "subscription_events_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      subscriptions: {
        Row: {
          cancelled_at: string | null
          created_at: string
          frequency_days: number
          id: string
          next_date: string
          product_id: string
          quantity: number
          status: string
          updated_at: string
          user_id: string
        }
        ComputedFields: never
        Insert: {
          cancelled_at?: string | null
          created_at?: string
          frequency_days: number
          id?: string
          next_date: string
          product_id: string
          quantity: number
          status?: string
          updated_at?: string
          user_id: string
        }
        Update: {
          cancelled_at?: string | null
          created_at?: string
          frequency_days?: number
          id?: string
          next_date?: string
          product_id?: string
          quantity?: number
          status?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "subscriptions_product_id_fkey"
            columns: ["product_id"]
            isOneToOne: false
            referencedRelation: "products"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "subscriptions_user_id_fkey"
            columns: ["user_id"]
            isOneToOne: false
            referencedRelation: "profiles"
            referencedColumns: ["id"]
          },
        ]
      }
      user_roles: {
        Row: {
          created_at: string
          id: string
          role: Database["public"]["Enums"]["app_role"]
          user_id: string
        }
        ComputedFields: never
        Insert: {
          created_at?: string
          id?: string
          role: Database["public"]["Enums"]["app_role"]
          user_id: string
        }
        Update: {
          created_at?: string
          id?: string
          role?: Database["public"]["Enums"]["app_role"]
          user_id?: string
        }
        Relationships: []
      }
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      best_sellers: {
        Args: { _limit?: number }
        Returns: {
          product_id: string
          quantity: number
        }[]
      }
      has_role: {
        Args: {
          _role: Database["public"]["Enums"]["app_role"]
          _user_id: string
        }
        Returns: boolean
      }
      loyalty_balance: {
        Args: { _user_id: string }
        Returns: {
          available: number
          earned_total: number
          expired: number
          pending: number
        }[]
      }
      my_loyalty_balance: {
        Args: Record<PropertyKey, never>
        Returns: {
          available: number
          earned_total: number
          expired: number
          pending: number
        }[]
      }
      order_status_transition_ok: {
        Args: { _from: string; _to: string }
        Returns: boolean
      }
      place_order: {
        Args: {
          _cep: string
          _customer_name: string
          _customer_phone: string
          _delivery_address: string
          _delivery_date: string
          _delivery_slot: string
          _idempotency_key: string
          _items: Json
          _notes: string
          _payment_method: string
          _user_id: string
        }
        Returns: Json
      }
      slot_availability: {
        Args: { _from: string; _to: string }
        Returns: {
          day: string
          remaining: number
          slot_id: string
        }[]
      }
    }
    Enums: {
      app_role: "admin" | "user"
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {
      app_role: ["admin", "user"],
    },
  },
} as const
