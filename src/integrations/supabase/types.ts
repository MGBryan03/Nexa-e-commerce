export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "14.18";
  };
  public: {
    Tables: {
      addresses: {
        Row: {
          cep: string;
          city: string;
          complement: string | null;
          created_at: string;
          district: string;
          id: string;
          is_default: boolean;
          label: string;
          number: string;
          state: string;
          street: string;
          updated_at: string;
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          cep: string;
          city: string;
          complement?: string | null;
          created_at?: string;
          district: string;
          id?: string;
          is_default?: boolean;
          label?: string;
          number: string;
          state: string;
          street: string;
          updated_at?: string;
          user_id: string;
        };
        Update: {
          cep?: string;
          city?: string;
          complement?: string | null;
          created_at?: string;
          district?: string;
          id?: string;
          is_default?: boolean;
          label?: string;
          number?: string;
          state?: string;
          street?: string;
          updated_at?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "addresses_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
        ];
      };
      cart_items: {
        Row: {
          product_id: string;
          qty: number;
          updated_at: string;
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          product_id: string;
          qty: number;
          updated_at?: string;
          user_id: string;
        };
        Update: {
          product_id?: string;
          qty?: number;
          updated_at?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "cart_items_product_id_fkey";
            columns: ["product_id"];
            isOneToOne: false;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "cart_items_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
        ];
      };
      categories: {
        Row: {
          created_at: string;
          emoji: string;
          name: string;
          slug: string;
          sort_order: number;
          store_id: string | null;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          emoji: string;
          name: string;
          slug: string;
          sort_order?: number;
          store_id?: string | null;
        };
        Update: {
          created_at?: string;
          emoji?: string;
          name?: string;
          slug?: string;
          sort_order?: number;
          store_id?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "categories_store_id_fkey";
            columns: ["store_id"];
            isOneToOne: false;
            referencedRelation: "stores";
            referencedColumns: ["id"];
          },
        ];
      };
      delivery_closures: {
        Row: {
          day: string;
          reason: string;
        };
        ComputedFields: never;
        Insert: {
          day: string;
          reason: string;
        };
        Update: {
          day?: string;
          reason?: string;
        };
        Relationships: [];
      };
      delivery_settings: {
        Row: {
          delivery_fee: number;
          free_threshold: number | null;
          id: boolean;
          max_days_ahead: number;
          min_lead_minutes: number;
          min_order: number;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          delivery_fee?: number;
          free_threshold?: number | null;
          id?: boolean;
          max_days_ahead?: number;
          min_lead_minutes?: number;
          min_order?: number;
          updated_at?: string;
        };
        Update: {
          delivery_fee?: number;
          free_threshold?: number | null;
          id?: boolean;
          max_days_ahead?: number;
          min_lead_minutes?: number;
          min_order?: number;
          updated_at?: string;
        };
        Relationships: [];
      };
      delivery_slots: {
        Row: {
          active: boolean;
          capacity: number;
          end_hour: number;
          id: string;
          label: string;
          start_hour: number;
          weekdays: number[];
        };
        ComputedFields: never;
        Insert: {
          active?: boolean;
          capacity?: number;
          end_hour: number;
          id: string;
          label: string;
          start_hour: number;
          weekdays?: number[];
        };
        Update: {
          active?: boolean;
          capacity?: number;
          end_hour?: number;
          id?: string;
          label?: string;
          start_hour?: number;
          weekdays?: number[];
        };
        Relationships: [];
      };
      delivery_zones: {
        Row: {
          active: boolean;
          cep_end: string;
          cep_start: string;
          fee_override: number | null;
          id: string;
          name: string;
        };
        ComputedFields: never;
        Insert: {
          active?: boolean;
          cep_end: string;
          cep_start: string;
          fee_override?: number | null;
          id?: string;
          name: string;
        };
        Update: {
          active?: boolean;
          cep_end?: string;
          cep_start?: string;
          fee_override?: number | null;
          id?: string;
          name?: string;
        };
        Relationships: [];
      };
      // Fase 30 (migration 0021): adicionado manualmente até a próxima
      // regeneração dos tipos; regenerar sobrescreve sem perda.
      favorite_products: {
        Row: {
          created_at: string;
          notify_back_in_stock: boolean;
          notify_price_drop: boolean;
          price_at_favorite: number | null;
          product_id: string;
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          notify_back_in_stock?: boolean;
          notify_price_drop?: boolean;
          price_at_favorite?: number | null;
          product_id: string;
          user_id: string;
        };
        Update: {
          created_at?: string;
          notify_back_in_stock?: boolean;
          notify_price_drop?: boolean;
          price_at_favorite?: number | null;
          product_id?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "favorite_products_product_id_fkey";
            columns: ["product_id"];
            isOneToOne: false;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "favorite_products_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
        ];
      };
      // Fase 32 (migration 0023): manual até a próxima regeneração.
      loyalty_campaigns: {
        Row: {
          active: boolean;
          bonus_points: number;
          created_at: string;
          description: string | null;
          ends_at: string | null;
          id: string;
          min_subtotal: number;
          multiplier: number;
          name: string;
          starts_at: string | null;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          active?: boolean;
          bonus_points?: number;
          created_at?: string;
          description?: string | null;
          ends_at?: string | null;
          id?: string;
          min_subtotal?: number;
          multiplier?: number;
          name: string;
          starts_at?: string | null;
          updated_at?: string;
        };
        Update: {
          active?: boolean;
          bonus_points?: number;
          created_at?: string;
          description?: string | null;
          ends_at?: string | null;
          id?: string;
          min_subtotal?: number;
          multiplier?: number;
          name?: string;
          starts_at?: string | null;
          updated_at?: string;
        };
        Relationships: [];
      };
      // Fase 32 (migration 0023): manual até a próxima regeneração.
      loyalty_point_allocations: {
        Row: {
          created_at: string;
          credit_id: string;
          debit_id: string;
          id: string;
          points: number;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          credit_id: string;
          debit_id: string;
          id?: string;
          points: number;
        };
        Update: {
          created_at?: string;
          credit_id?: string;
          debit_id?: string;
          id?: string;
          points?: number;
        };
        Relationships: [
          {
            foreignKeyName: "loyalty_point_allocations_debit_id_fkey";
            columns: ["debit_id"];
            isOneToOne: false;
            referencedRelation: "loyalty_transactions";
            referencedColumns: ["id"];
          },
        ];
      };
      // Fase 32 (migration 0023): manual até a próxima regeneração.
      loyalty_rewards: {
        Row: {
          active: boolean;
          created_at: string;
          description: string | null;
          discount_type: string;
          ends_at: string | null;
          id: string;
          limit_per_user: number | null;
          name: string;
          points_cost: number;
          sort_order: number;
          starts_at: string | null;
          stock: number | null;
          updated_at: string;
          value: number | null;
        };
        ComputedFields: never;
        Insert: {
          active?: boolean;
          created_at?: string;
          description?: string | null;
          discount_type: string;
          ends_at?: string | null;
          id?: string;
          limit_per_user?: number | null;
          name: string;
          points_cost: number;
          sort_order?: number;
          starts_at?: string | null;
          stock?: number | null;
          updated_at?: string;
          value?: number | null;
        };
        Update: {
          active?: boolean;
          created_at?: string;
          description?: string | null;
          discount_type?: string;
          ends_at?: string | null;
          id?: string;
          limit_per_user?: number | null;
          name?: string;
          points_cost?: number;
          sort_order?: number;
          starts_at?: string | null;
          stock?: number | null;
          updated_at?: string;
          value?: number | null;
        };
        Relationships: [];
      };
      // Fase 32 (migration 0023): manual até a próxima regeneração.
      loyalty_settings: {
        Row: {
          active: boolean;
          expiration_months: number;
          id: boolean;
          max_redeem_share_of_order: number;
          min_redeem_points: number;
          points_per_real: number;
          points_per_real_redeemed: number;
          redemption_enabled: boolean;
          scheduler_enabled: boolean;
          scheduler_status: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          active?: boolean;
          expiration_months?: number;
          id?: boolean;
          max_redeem_share_of_order?: number;
          min_redeem_points?: number;
          points_per_real?: number;
          points_per_real_redeemed?: number;
          redemption_enabled?: boolean;
          scheduler_enabled?: boolean;
          scheduler_status?: string;
          updated_at?: string;
        };
        Update: {
          active?: boolean;
          expiration_months?: number;
          id?: boolean;
          max_redeem_share_of_order?: number;
          min_redeem_points?: number;
          points_per_real?: number;
          points_per_real_redeemed?: number;
          redemption_enabled?: boolean;
          scheduler_enabled?: boolean;
          scheduler_status?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      // Fase 32 (migration 0023): manual até a próxima regeneração.
      loyalty_tiers: {
        Row: {
          active: boolean;
          benefit: string | null;
          created_at: string;
          id: string;
          min_lifetime_points: number;
          multiplier: number;
          name: string;
          sort_order: number;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          active?: boolean;
          benefit?: string | null;
          created_at?: string;
          id?: string;
          min_lifetime_points?: number;
          multiplier?: number;
          name: string;
          sort_order?: number;
          updated_at?: string;
        };
        Update: {
          active?: boolean;
          benefit?: string | null;
          created_at?: string;
          id?: string;
          min_lifetime_points?: number;
          multiplier?: number;
          name?: string;
          sort_order?: number;
          updated_at?: string;
        };
        Relationships: [];
      };
      loyalty_transactions: {
        Row: {
          campaign_id: string | null;
          confirmed_at: string | null;
          created_at: string;
          description: string;
          earn_key: string | null;
          expires_at: string | null;
          id: string;
          idempotency_key: string | null;
          kind: string;
          metadata: Json;
          order_ref: string | null;
          points: number;
          reversal_of: string | null;
          reward_id: string | null;
          status: string;
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          campaign_id?: string | null;
          confirmed_at?: string | null;
          created_at?: string;
          description: string;
          earn_key?: string | null;
          expires_at?: string | null;
          id?: string;
          idempotency_key?: string | null;
          kind: string;
          metadata?: Json;
          order_ref?: string | null;
          points: number;
          reversal_of?: string | null;
          reward_id?: string | null;
          status?: string;
          user_id: string;
        };
        Update: {
          campaign_id?: string | null;
          confirmed_at?: string | null;
          created_at?: string;
          description?: string;
          earn_key?: string | null;
          expires_at?: string | null;
          id?: string;
          idempotency_key?: string | null;
          kind?: string;
          metadata?: Json;
          order_ref?: string | null;
          points?: number;
          reversal_of?: string | null;
          reward_id?: string | null;
          status?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "loyalty_transactions_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
        ];
      };
      media_assets: {
        Row: {
          alt_text: string | null;
          bucket: string;
          created_at: string;
          created_by: string | null;
          filename: string;
          height: number | null;
          id: string;
          mime: string;
          path: string;
          size_bytes: number;
          store_id: string | null;
          updated_at: string;
          variants: Json;
          width: number | null;
        };
        ComputedFields: never;
        Insert: {
          alt_text?: string | null;
          bucket?: string;
          created_at?: string;
          created_by?: string | null;
          filename: string;
          height?: number | null;
          id?: string;
          mime: string;
          path: string;
          size_bytes: number;
          store_id?: string | null;
          updated_at?: string;
          variants?: Json;
          width?: number | null;
        };
        Update: {
          alt_text?: string | null;
          bucket?: string;
          created_at?: string;
          created_by?: string | null;
          filename?: string;
          height?: number | null;
          id?: string;
          mime?: string;
          path?: string;
          size_bytes?: number;
          store_id?: string | null;
          updated_at?: string;
          variants?: Json;
          width?: number | null;
        };
        Relationships: [
          {
            foreignKeyName: "media_assets_store_id_fkey";
            columns: ["store_id"];
            isOneToOne: false;
            referencedRelation: "stores";
            referencedColumns: ["id"];
          },
        ];
      };
      media_links: {
        Row: {
          created_at: string;
          created_by: string | null;
          entity_id: string;
          entity_type: string;
          id: string;
          media_id: string;
          role: string;
          sort_order: number;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          created_by?: string | null;
          entity_id: string;
          entity_type: string;
          id?: string;
          media_id: string;
          role?: string;
          sort_order?: number;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          created_by?: string | null;
          entity_id?: string;
          entity_type?: string;
          id?: string;
          media_id?: string;
          role?: string;
          sort_order?: number;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "media_links_media_id_fkey";
            columns: ["media_id"];
            isOneToOne: false;
            referencedRelation: "media_assets";
            referencedColumns: ["id"];
          },
        ];
      };
      notification_preferences: {
        Row: {
          back_in_stock: boolean;
          channel_email: boolean;
          channel_whatsapp: boolean;
          order_confirmed: boolean;
          order_delivered: boolean;
          order_out_for_delivery: boolean;
          order_preparing: boolean;
          recurring_reminder: boolean;
          updated_at: string;
          user_id: string;
          whatsapp_consent_at: string | null;
        };
        ComputedFields: never;
        Insert: {
          back_in_stock?: boolean;
          channel_email?: boolean;
          channel_whatsapp?: boolean;
          order_confirmed?: boolean;
          order_delivered?: boolean;
          order_out_for_delivery?: boolean;
          order_preparing?: boolean;
          recurring_reminder?: boolean;
          updated_at?: string;
          user_id: string;
          whatsapp_consent_at?: string | null;
        };
        Update: {
          back_in_stock?: boolean;
          channel_email?: boolean;
          channel_whatsapp?: boolean;
          order_confirmed?: boolean;
          order_delivered?: boolean;
          order_out_for_delivery?: boolean;
          order_preparing?: boolean;
          recurring_reminder?: boolean;
          updated_at?: string;
          user_id?: string;
          whatsapp_consent_at?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "notification_preferences_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: true;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
        ];
      };
      notifications: {
        Row: {
          body: string;
          channel: string;
          created_at: string;
          delivery_status: string;
          event: string;
          id: string;
          read_at: string | null;
          title: string;
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          body: string;
          channel?: string;
          created_at?: string;
          delivery_status?: string;
          event: string;
          id?: string;
          read_at?: string | null;
          title: string;
          user_id: string;
        };
        Update: {
          body?: string;
          channel?: string;
          created_at?: string;
          delivery_status?: string;
          event?: string;
          id?: string;
          read_at?: string | null;
          title?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "notifications_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
        ];
      };
      order_internal_notes: {
        Row: {
          notes: string;
          order_id: string;
          updated_at: string;
          updated_by: string | null;
        };
        ComputedFields: never;
        Insert: {
          notes: string;
          order_id: string;
          updated_at?: string;
          updated_by?: string | null;
        };
        Update: {
          notes?: string;
          order_id?: string;
          updated_at?: string;
          updated_by?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "order_internal_notes_order_id_fkey";
            columns: ["order_id"];
            isOneToOne: true;
            referencedRelation: "orders";
            referencedColumns: ["id"];
          },
        ];
      };
      order_items: {
        Row: {
          actual_grams: number | null;
          approved_at: string | null;
          ean: string | null;
          estimated_grams: number | null;
          id: string;
          order_id: string;
          product_brand: string;
          product_id: string;
          product_name: string;
          product_unit: string;
          quantity: number;
          sale_mode: string;
          sku: string | null;
          subtotal: number;
          unit_price: number;
          variant_id: string | null;
          variant_name: string | null;
          weight_approval_status: string;
        };
        ComputedFields: never;
        Insert: {
          actual_grams?: number | null;
          approved_at?: string | null;
          ean?: string | null;
          estimated_grams?: number | null;
          id?: string;
          order_id: string;
          product_brand: string;
          product_id: string;
          product_name: string;
          product_unit: string;
          quantity: number;
          sale_mode?: string;
          sku?: string | null;
          subtotal: number;
          unit_price: number;
          variant_id?: string | null;
          variant_name?: string | null;
          weight_approval_status?: string;
        };
        Update: {
          actual_grams?: number | null;
          approved_at?: string | null;
          ean?: string | null;
          estimated_grams?: number | null;
          id?: string;
          order_id?: string;
          product_brand?: string;
          product_id?: string;
          product_name?: string;
          product_unit?: string;
          quantity?: number;
          sale_mode?: string;
          sku?: string | null;
          subtotal?: number;
          unit_price?: number;
          variant_id?: string | null;
          variant_name?: string | null;
          weight_approval_status?: string;
        };
        Relationships: [
          {
            foreignKeyName: "order_items_order_id_fkey";
            columns: ["order_id"];
            isOneToOne: false;
            referencedRelation: "orders";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "order_items_product_id_fkey";
            columns: ["product_id"];
            isOneToOne: false;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
        ];
      };
      // Fase 32 (migration 0023): manual até a próxima regeneração.
      order_loyalty_redemptions: {
        Row: {
          base_cents: number;
          created_at: string;
          discount_cents: number;
          discount_type: string;
          id: string;
          order_id: string;
          points: number;
          reversal_transaction_id: string | null;
          reversed_at: string | null;
          reward_id: string | null;
          transaction_id: string;
          user_id: string;
          value_snapshot: number | null;
        };
        ComputedFields: never;
        Insert: {
          base_cents: number;
          created_at?: string;
          discount_cents: number;
          discount_type: string;
          id?: string;
          order_id: string;
          points: number;
          reversal_transaction_id?: string | null;
          reversed_at?: string | null;
          reward_id?: string | null;
          transaction_id: string;
          user_id: string;
          value_snapshot?: number | null;
        };
        Update: {
          base_cents?: number;
          created_at?: string;
          discount_cents?: number;
          discount_type?: string;
          id?: string;
          order_id?: string;
          points?: number;
          reversal_transaction_id?: string | null;
          reversed_at?: string | null;
          reward_id?: string | null;
          transaction_id?: string;
          user_id?: string;
          value_snapshot?: number | null;
        };
        Relationships: [
          {
            foreignKeyName: "order_loyalty_redemptions_order_id_fkey";
            columns: ["order_id"];
            isOneToOne: false;
            referencedRelation: "orders";
            referencedColumns: ["id"];
          },
        ];
      };
      orders: {
        Row: {
          created_at: string;
          customer_name: string;
          customer_phone: string;
          delivered_at: string | null;
          delivery_address: string;
          delivery_date: string;
          delivery_fee: number;
          delivery_slot: string;
          discount: number;
          id: string;
          idempotency_key: string;
          internal_notes: string | null;
          notes: string | null;
          operational_status: string | null;
          order_number: string;
          payment_method: string | null;
          status: string;
          store_id: string | null;
          subtotal: number;
          total: number;
          updated_at: string;
          user_id: string | null;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          customer_name: string;
          customer_phone: string;
          delivery_address: string;
          delivery_date: string;
          delivery_fee?: number;
          delivery_slot: string;
          discount?: number;
          id?: string;
          idempotency_key: string;
          internal_notes?: string | null;
          notes?: string | null;
          operational_status?: string | null;
          order_number?: string;
          payment_method?: string | null;
          status?: string;
          store_id?: string | null;
          subtotal: number;
          total: number;
          updated_at?: string;
          user_id?: string | null;
        };
        Update: {
          created_at?: string;
          customer_name?: string;
          customer_phone?: string;
          delivered_at?: string | null;
          delivery_address?: string;
          delivery_date?: string;
          delivery_fee?: number;
          delivery_slot?: string;
          discount?: number;
          id?: string;
          idempotency_key?: string;
          internal_notes?: string | null;
          notes?: string | null;
          order_number?: string;
          payment_method?: string | null;
          status?: string;
          store_id?: string | null;
          subtotal?: number;
          total?: number;
          updated_at?: string;
          user_id?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "orders_delivery_slot_fkey";
            columns: ["delivery_slot"];
            isOneToOne: false;
            referencedRelation: "delivery_slots";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "orders_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "orders_store_id_fkey";
            columns: ["store_id"];
            isOneToOne: false;
            referencedRelation: "stores";
            referencedColumns: ["id"];
          },
        ];
      };
      // Fase 31 (migration 0022): adicionado manualmente até a próxima
      // regeneração dos tipos; regenerar sobrescreve sem perda.
      pantry_events: {
        Row: {
          client_key: string;
          created_at: string;
          id: string;
          item_id: string | null;
          kind: string;
          name_snapshot: string | null;
          note: string | null;
          occurred_at: string;
          order_id: string | null;
          product_id: string | null;
          qty_after: number | null;
          qty_delta: number;
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          client_key: string;
          created_at?: string;
          id?: string;
          item_id?: string | null;
          kind: string;
          name_snapshot?: string | null;
          note?: string | null;
          occurred_at?: string;
          order_id?: string | null;
          product_id?: string | null;
          qty_after?: number | null;
          qty_delta: number;
          user_id: string;
        };
        Update: {
          client_key?: string;
          created_at?: string;
          id?: string;
          item_id?: string | null;
          kind?: string;
          name_snapshot?: string | null;
          note?: string | null;
          occurred_at?: string;
          order_id?: string | null;
          product_id?: string | null;
          qty_after?: number | null;
          qty_delta?: number;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "pantry_events_item_id_fkey";
            columns: ["item_id"];
            isOneToOne: false;
            referencedRelation: "pantry_items";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "pantry_events_order_id_fkey";
            columns: ["order_id"];
            isOneToOne: false;
            referencedRelation: "orders";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "pantry_events_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
        ];
      };
      // Fase 31 (migration 0022): pantry_items expandida manualmente.
      pantry_items: {
        Row: {
          acquired_on: string | null;
          archived_at: string | null;
          category: string;
          client_key: string;
          consumption_frequency_days: number | null;
          created_at: string;
          expires_on: string | null;
          id: string;
          informed_at: string | null;
          manual_name: string | null;
          min_qty: number | null;
          name_snapshot: string | null;
          notes: string | null;
          opened_on: string | null;
          product_id: string | null;
          qty: number;
          source: string;
          unit: string;
          updated_at: string;
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          acquired_on?: string | null;
          archived_at?: string | null;
          category?: string;
          client_key: string;
          consumption_frequency_days?: number | null;
          created_at?: string;
          expires_on?: string | null;
          id?: string;
          informed_at?: string | null;
          manual_name?: string | null;
          min_qty?: number | null;
          name_snapshot?: string | null;
          notes?: string | null;
          opened_on?: string | null;
          product_id?: string | null;
          qty?: number;
          source?: string;
          unit?: string;
          updated_at?: string;
          user_id: string;
        };
        Update: {
          acquired_on?: string | null;
          archived_at?: string | null;
          category?: string;
          client_key?: string;
          consumption_frequency_days?: number | null;
          created_at?: string;
          expires_on?: string | null;
          id?: string;
          informed_at?: string | null;
          manual_name?: string | null;
          min_qty?: number | null;
          name_snapshot?: string | null;
          notes?: string | null;
          opened_on?: string | null;
          product_id?: string | null;
          qty?: number;
          source?: string;
          unit?: string;
          updated_at?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "pantry_items_product_id_fkey";
            columns: ["product_id"];
            isOneToOne: false;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "pantry_items_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
        ];
      };
      // Fase 31 (migration 0022): manual até a próxima regeneração.
      pantry_order_imports: {
        Row: {
          id: string;
          imported_at: string;
          items_count: number;
          order_id: string;
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          id?: string;
          imported_at?: string;
          items_count?: number;
          order_id: string;
          user_id: string;
        };
        Update: {
          id?: string;
          imported_at?: string;
          items_count?: number;
          order_id?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "pantry_order_imports_order_id_fkey";
            columns: ["order_id"];
            isOneToOne: false;
            referencedRelation: "orders";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "pantry_order_imports_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
        ];
      };
      // Fase 31 (migration 0022): manual até a próxima regeneração.
      pantry_preferences: {
        Row: {
          alerts_enabled: boolean;
          created_at: string;
          default_category: string;
          expiry_alerts: boolean;
          expiry_warning_days: number;
          low_stock_alerts: boolean;
          repurchase_alerts: boolean;
          running_out_warning_days: number;
          updated_at: string;
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          alerts_enabled?: boolean;
          created_at?: string;
          default_category?: string;
          expiry_alerts?: boolean;
          expiry_warning_days?: number;
          low_stock_alerts?: boolean;
          repurchase_alerts?: boolean;
          running_out_warning_days?: number;
          updated_at?: string;
          user_id: string;
        };
        Update: {
          alerts_enabled?: boolean;
          created_at?: string;
          default_category?: string;
          expiry_alerts?: boolean;
          expiry_warning_days?: number;
          low_stock_alerts?: boolean;
          repurchase_alerts?: boolean;
          running_out_warning_days?: number;
          updated_at?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "pantry_preferences_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: true;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
        ];
      };
      product_costs: {
        Row: {
          cost_price: number;
          product_id: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          cost_price: number;
          product_id: string;
          updated_at?: string;
        };
        Update: {
          cost_price?: number;
          product_id?: string;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "product_costs_product_id_fkey";
            columns: ["product_id"];
            isOneToOne: true;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
        ];
      };
      product_variants: {
        Row: {
          created_at: string;
          ean: string | null;
          external_id: string | null;
          external_source: string | null;
          id: string;
          image_url: string | null;
          min_stock: number | null;
          name: string;
          old_price: number | null;
          packaging: string | null;
          price: number;
          product_id: string;
          size_label: string | null;
          sku: string | null;
          status: string;
          stock: number | null;
          store_id: string | null;
          sync_version: number;
          synced_at: string | null;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          ean?: string | null;
          external_id?: string | null;
          external_source?: string | null;
          id: string;
          image_url?: string | null;
          min_stock?: number | null;
          name: string;
          old_price?: number | null;
          packaging?: string | null;
          price: number;
          product_id: string;
          size_label?: string | null;
          sku?: string | null;
          status?: string;
          stock?: number | null;
          store_id?: string | null;
          sync_version?: number;
          synced_at?: string | null;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          ean?: string | null;
          external_id?: string | null;
          external_source?: string | null;
          id?: string;
          image_url?: string | null;
          min_stock?: number | null;
          name?: string;
          old_price?: number | null;
          packaging?: string | null;
          price?: number;
          product_id?: string;
          size_label?: string | null;
          sku?: string | null;
          status?: string;
          stock?: number | null;
          store_id?: string | null;
          sync_version?: number;
          synced_at?: string | null;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "product_variants_product_id_fkey";
            columns: ["product_id"];
            isOneToOne: false;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "product_variants_store_id_fkey";
            columns: ["store_id"];
            isOneToOne: false;
            referencedRelation: "stores";
            referencedColumns: ["id"];
          },
        ];
      };
      products: {
        Row: {
          active: boolean;
          allergens: string | null;
          brand: string;
          category_name: string | null;
          category_slug: string;
          created_at: string;
          default_grams: number | null;
          description: string | null;
          ean: string | null;
          emoji: string;
          external_id: string | null;
          external_source: string | null;
          featured: boolean;
          gluten_free: boolean | null;
          high_protein: boolean | null;
          id: string;
          image_url: string | null;
          images: string[];
          ingredients: string | null;
          lactose_free: boolean | null;
          manufacturer: string | null;
          min_increment_grams: number | null;
          min_stock: number | null;
          name: string;
          net_content: string | null;
          notes: string | null;
          nutrition: string | null;
          old_price: number | null;
          organic: boolean | null;
          origin: string | null;
          pack_qty: number | null;
          price: number;
          price_per_kg: number | null;
          related_ids: string[];
          sale_mode: string;
          short_description: string | null;
          sku: string | null;
          slug: string | null;
          status: string;
          stock: number | null;
          storage_info: string | null;
          store_id: string | null;
          subcategory: string | null;
          sync_version: number;
          synced_at: string | null;
          unit: string;
          updated_at: string;
          vegan: boolean | null;
          volume_unit: string | null;
          volume_value: number | null;
          weight_tolerance_percent: number | null;
          weight_unit: string | null;
          weight_value: number | null;
        };
        ComputedFields: never;
        Insert: {
          active?: boolean;
          allergens?: string | null;
          brand: string;
          category_name?: string | null;
          category_slug: string;
          created_at?: string;
          default_grams?: number | null;
          description?: string | null;
          ean?: string | null;
          emoji: string;
          external_id?: string | null;
          external_source?: string | null;
          featured?: boolean;
          gluten_free?: boolean | null;
          high_protein?: boolean | null;
          id: string;
          image_url?: string | null;
          images?: string[];
          ingredients?: string | null;
          lactose_free?: boolean | null;
          manufacturer?: string | null;
          min_increment_grams?: number | null;
          min_stock?: number | null;
          name: string;
          net_content?: string | null;
          notes?: string | null;
          nutrition?: string | null;
          old_price?: number | null;
          organic?: boolean | null;
          origin?: string | null;
          pack_qty?: number | null;
          price: number;
          price_per_kg?: number | null;
          related_ids?: string[];
          sale_mode?: string;
          short_description?: string | null;
          sku?: string | null;
          slug?: string | null;
          status?: string;
          stock?: number | null;
          storage_info?: string | null;
          store_id?: string | null;
          subcategory?: string | null;
          sync_version?: number;
          synced_at?: string | null;
          unit: string;
          updated_at?: string;
          vegan?: boolean | null;
          volume_unit?: string | null;
          volume_value?: number | null;
          weight_tolerance_percent?: number | null;
          weight_unit?: string | null;
          weight_value?: number | null;
        };
        Update: {
          active?: boolean;
          allergens?: string | null;
          brand?: string;
          category_name?: string | null;
          category_slug?: string;
          created_at?: string;
          default_grams?: number | null;
          description?: string | null;
          ean?: string | null;
          emoji?: string;
          external_id?: string | null;
          external_source?: string | null;
          featured?: boolean;
          gluten_free?: boolean | null;
          high_protein?: boolean | null;
          id?: string;
          image_url?: string | null;
          images?: string[];
          ingredients?: string | null;
          lactose_free?: boolean | null;
          manufacturer?: string | null;
          min_increment_grams?: number | null;
          min_stock?: number | null;
          name?: string;
          net_content?: string | null;
          notes?: string | null;
          nutrition?: string | null;
          old_price?: number | null;
          organic?: boolean | null;
          origin?: string | null;
          pack_qty?: number | null;
          price?: number;
          price_per_kg?: number | null;
          related_ids?: string[];
          sale_mode?: string;
          short_description?: string | null;
          sku?: string | null;
          slug?: string | null;
          status?: string;
          stock?: number | null;
          storage_info?: string | null;
          store_id?: string | null;
          subcategory?: string | null;
          sync_version?: number;
          synced_at?: string | null;
          unit?: string;
          updated_at?: string;
          vegan?: boolean | null;
          volume_unit?: string | null;
          volume_value?: number | null;
          weight_tolerance_percent?: number | null;
          weight_unit?: string | null;
          weight_value?: number | null;
        };
        Relationships: [
          {
            foreignKeyName: "products_category_slug_fkey";
            columns: ["category_slug"];
            isOneToOne: false;
            referencedRelation: "categories";
            referencedColumns: ["slug"];
          },
          {
            foreignKeyName: "products_store_id_fkey";
            columns: ["store_id"];
            isOneToOne: false;
            referencedRelation: "stores";
            referencedColumns: ["id"];
          },
        ];
      };
      profiles: {
        Row: {
          created_at: string;
          full_name: string | null;
          id: string;
          phone: string | null;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          full_name?: string | null;
          id: string;
          phone?: string | null;
          updated_at?: string;
        };
        Update: {
          created_at?: string;
          full_name?: string | null;
          id?: string;
          phone?: string | null;
          updated_at?: string;
        };
        Relationships: [];
      };
      search_synonyms: {
        Row: {
          active: boolean;
          created_at: string;
          expansion: string;
          id: string;
          term: string;
        };
        ComputedFields: never;
        Insert: {
          active?: boolean;
          created_at?: string;
          expansion: string;
          id?: string;
          term: string;
        };
        Update: {
          active?: boolean;
          created_at?: string;
          expansion?: string;
          id?: string;
          term?: string;
        };
        Relationships: [];
      };
      search_terms: {
        Row: {
          count: number;
          last_at: string;
          term: string;
        };
        ComputedFields: never;
        Insert: {
          count?: number;
          last_at?: string;
          term: string;
        };
        Update: {
          count?: number;
          last_at?: string;
          term?: string;
        };
        Relationships: [];
      };
      // Fase 30 (migration 0021): manual até a próxima regeneração.
      shopping_list_items: {
        Row: {
          client_key: string;
          completed: boolean;
          created_at: string;
          id: string;
          list_id: string;
          manual_name: string | null;
          note: string | null;
          product_id: string | null;
          quantity: number;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          client_key: string;
          completed?: boolean;
          created_at?: string;
          id?: string;
          list_id: string;
          manual_name?: string | null;
          note?: string | null;
          product_id?: string | null;
          quantity?: number;
          updated_at?: string;
        };
        Update: {
          client_key?: string;
          completed?: boolean;
          created_at?: string;
          id?: string;
          list_id?: string;
          manual_name?: string | null;
          note?: string | null;
          product_id?: string | null;
          quantity?: number;
          updated_at?: string;
        };
        Relationships: [
          {
            foreignKeyName: "shopping_list_items_list_id_fkey";
            columns: ["list_id"];
            isOneToOne: false;
            referencedRelation: "shopping_lists";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "shopping_list_items_product_id_fkey";
            columns: ["product_id"];
            isOneToOne: false;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
        ];
      };
      shopping_lists: {
        Row: {
          archived_at: string | null;
          client_key: string;
          created_at: string;
          id: string;
          name: string;
          share_enabled: boolean;
          share_token_hash: string | null;
          updated_at: string;
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          archived_at?: string | null;
          client_key: string;
          created_at?: string;
          id?: string;
          name: string;
          share_enabled?: boolean;
          share_token_hash?: string | null;
          updated_at?: string;
          user_id: string;
        };
        Update: {
          archived_at?: string | null;
          client_key?: string;
          created_at?: string;
          id?: string;
          name?: string;
          share_enabled?: boolean;
          share_token_hash?: string | null;
          updated_at?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "shopping_lists_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
        ];
      };
      stores: {
        Row: {
          active: boolean;
          address: string | null;
          contact_email: string | null;
          contact_whatsapp: string | null;
          created_at: string;
          id: string;
          logo_url: string | null;
          name: string;
          primary_color: string | null;
          slug: string;
          updated_at: string;
        };
        ComputedFields: never;
        Insert: {
          active?: boolean;
          address?: string | null;
          contact_email?: string | null;
          contact_whatsapp?: string | null;
          created_at?: string;
          id?: string;
          logo_url?: string | null;
          name: string;
          primary_color?: string | null;
          slug: string;
          updated_at?: string;
        };
        Update: {
          active?: boolean;
          address?: string | null;
          contact_email?: string | null;
          contact_whatsapp?: string | null;
          created_at?: string;
          id?: string;
          logo_url?: string | null;
          name?: string;
          primary_color?: string | null;
          slug?: string;
          updated_at?: string;
        };
        Relationships: [];
      };
      // Fase 32 (migration 0023): manual até a próxima regeneração.
      subscription_items: {
        Row: {
          created_at: string;
          estimated_grams: number | null;
          id: string;
          product_id: string;
          quantity: number;
          subscription_id: string;
          updated_at: string;
          variant_id: string | null;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          estimated_grams?: number | null;
          id?: string;
          product_id: string;
          quantity?: number;
          subscription_id: string;
          updated_at?: string;
          variant_id?: string | null;
        };
        Update: {
          created_at?: string;
          estimated_grams?: number | null;
          id?: string;
          product_id?: string;
          quantity?: number;
          subscription_id?: string;
          updated_at?: string;
          variant_id?: string | null;
        };
        Relationships: [
          {
            foreignKeyName: "subscription_items_subscription_id_fkey";
            columns: ["subscription_id"];
            isOneToOne: false;
            referencedRelation: "subscriptions";
            referencedColumns: ["id"];
          },
        ];
      };
      // Fase 32 (migration 0023): manual até a próxima regeneração.
      subscription_occurrences: {
        Row: {
          confirmed_at: string | null;
          created_at: string;
          delivery_fee_cents: number;
          id: string;
          items_snapshot: Json;
          notified_at: string | null;
          occurrence_date: string;
          order_id: string | null;
          problems: Json;
          savings_cents: number;
          skipped_at: string | null;
          status: string;
          subtotal_cents: number;
          subscription_id: string;
          total_cents: number;
          updated_at: string;
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          confirmed_at?: string | null;
          created_at?: string;
          delivery_fee_cents?: number;
          id?: string;
          items_snapshot?: Json;
          notified_at?: string | null;
          occurrence_date: string;
          order_id?: string | null;
          problems?: Json;
          savings_cents?: number;
          skipped_at?: string | null;
          status?: string;
          subtotal_cents?: number;
          subscription_id: string;
          total_cents?: number;
          updated_at?: string;
          user_id: string;
        };
        Update: {
          confirmed_at?: string | null;
          created_at?: string;
          delivery_fee_cents?: number;
          id?: string;
          items_snapshot?: Json;
          notified_at?: string | null;
          occurrence_date?: string;
          order_id?: string | null;
          problems?: Json;
          savings_cents?: number;
          skipped_at?: string | null;
          status?: string;
          subtotal_cents?: number;
          subscription_id?: string;
          total_cents?: number;
          updated_at?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "subscription_occurrences_subscription_id_fkey";
            columns: ["subscription_id"];
            isOneToOne: false;
            referencedRelation: "subscriptions";
            referencedColumns: ["id"];
          },
        ];
      };
      subscription_events: {
        Row: {
          created_at: string;
          details: NonNullable<Json>;
          event: string;
          id: string;
          subscription_id: string;
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          details?: NonNullable<Json>;
          event: string;
          id?: string;
          subscription_id: string;
          user_id: string;
        };
        Update: {
          created_at?: string;
          details?: NonNullable<Json>;
          event?: string;
          id?: string;
          subscription_id?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "subscription_events_subscription_id_fkey";
            columns: ["subscription_id"];
            isOneToOne: false;
            referencedRelation: "subscriptions";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "subscription_events_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
        ];
      };
      subscriptions: {
        Row: {
          cancelled_at: string | null;
          cep: string | null;
          created_at: string;
          delivery_address: string | null;
          delivery_slot: string | null;
          frequency_days: number;
          frequency_type: string | null;
          fulfillment_type: string;
          id: string;
          interval_days: number | null;
          name: string | null;
          next_date: string;
          notes: string | null;
          product_id: string | null;
          quantity: number;
          status: string;
          updated_at: string;
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          cancelled_at?: string | null;
          cep?: string | null;
          created_at?: string;
          delivery_address?: string | null;
          delivery_slot?: string | null;
          frequency_days: number;
          frequency_type?: string | null;
          fulfillment_type?: string;
          id?: string;
          interval_days?: number | null;
          name?: string | null;
          next_date: string;
          notes?: string | null;
          product_id?: string | null;
          quantity?: number;
          status?: string;
          updated_at?: string;
          user_id: string;
        };
        Update: {
          cancelled_at?: string | null;
          cep?: string | null;
          created_at?: string;
          delivery_address?: string | null;
          delivery_slot?: string | null;
          frequency_days?: number;
          frequency_type?: string | null;
          fulfillment_type?: string;
          id?: string;
          interval_days?: number | null;
          name?: string | null;
          next_date?: string;
          notes?: string | null;
          product_id?: string | null;
          quantity?: number;
          status?: string;
          updated_at?: string;
          user_id?: string;
        };
        Relationships: [
          {
            foreignKeyName: "subscriptions_product_id_fkey";
            columns: ["product_id"];
            isOneToOne: false;
            referencedRelation: "products";
            referencedColumns: ["id"];
          },
          {
            foreignKeyName: "subscriptions_user_id_fkey";
            columns: ["user_id"];
            isOneToOne: false;
            referencedRelation: "profiles";
            referencedColumns: ["id"];
          },
        ];
      };
      user_roles: {
        Row: {
          created_at: string;
          id: string;
          role: Database["public"]["Enums"]["app_role"];
          user_id: string;
        };
        ComputedFields: never;
        Insert: {
          created_at?: string;
          id?: string;
          role: Database["public"]["Enums"]["app_role"];
          user_id: string;
        };
        Update: {
          created_at?: string;
          id?: string;
          role?: Database["public"]["Enums"]["app_role"];
          user_id?: string;
        };
        Relationships: [];
      };
    };
    Views: {
      [_ in never]: never;
    };
    Functions: {
      best_sellers: {
        Args: { _limit?: number };
        Returns: {
          product_id: string;
          quantity: number;
        }[];
      };
      // Fase 30 (migration 0021): manual até a próxima regeneração.
      get_shared_list: {
        Args: { _token: string };
        Returns: Json;
      };
      has_role: {
        Args: {
          _role: Database["public"]["Enums"]["app_role"];
          _user_id: string;
        };
        Returns: boolean;
      };
      // Fase 31 (migration 0022): manual até a próxima regeneração.
      import_delivered_order_to_pantry: {
        Args: { _order_id: string };
        Returns: Json;
      };
      loyalty_balance: {
        Args: { _user_id: string };
        Returns: {
          available: number;
          earned_total: number;
          expired: number;
          pending: number;
          debt: number;
          lifetime_points: number;
        }[];
      };
      media_usage: {
        Args: { _media_id: string };
        Returns: Json;
      };
      my_loyalty_balance: {
        Args: Record<PropertyKey, never>;
        Returns: {
          available: number;
          earned_total: number;
          expired: number;
          pending: number;
          debt: number;
          lifetime_points: number;
        }[];
      };
      order_status_transition_ok: {
        Args: { _from: string; _to: string };
        Returns: boolean;
      };
      // Fase 31 (migration 0022): manual até a próxima regeneração.
      pantry_apply_change: {
        Args: { _item_id: string; _kind: string; _note?: string; _qty: number };
        Returns: Json;
      };
      // Fase 32 (migration 0023): manual até a próxima regeneração.
      confirm_subscription_occurrence: {
        Args: { _occurrence_id: string };
        Returns: Json;
      };
      loyalty_admin_report: {
        Args: Record<PropertyKey, never>;
        Returns: Json;
      };
      loyalty_reverse_order_points: {
        Args: { _fraction: number; _order_id: string; _reason?: string | null };
        Returns: Json;
      };
      place_order_loyalty: {
        Args: {
          _abandoned_session_key_hash?: string | null;
          _cep: string;
          _checkout_fingerprint?: string | null;
          _coupon_code?: string | null;
          _customer_name: string;
          _customer_phone: string;
          _delivery_address: string;
          _delivery_date: string;
          _delivery_instructions?: string | null;
          _delivery_slot: string;
          _fulfillment_type?: string;
          _guest_token_hash?: string | null;
          _idempotency_key: string;
          _items: Json;
          _loyalty_points?: number;
          _notes: string;
          _payment_method: string;
          _reward_id?: string | null;
          _substitution_preference?: string;
          _user_id: string;
        };
        Returns: Json;
      };
      process_due_subscriptions: {
        Args: { _limit?: number; _now?: string };
        Returns: Json;
      };
      recurrence_admin_report: {
        Args: Record<PropertyKey, never>;
        Returns: Json;
      };
      skip_subscription_occurrence: {
        Args: { _occurrence_id: string };
        Returns: Json;
      };
      place_order: {
        Args: {
          _cep: string;
          _customer_name: string;
          _customer_phone: string;
          _delivery_address: string;
          _delivery_date: string;
          _delivery_slot: string;
          _idempotency_key: string;
          _items: Json;
          _notes: string;
          _payment_method: string;
          _user_id: string;
        };
        Returns: Json;
      };
      popular_search_terms: {
        Args: { _limit?: number };
        Returns: {
          count: number;
          term: string;
        }[];
      };
      record_search_term: {
        Args: { _term: string };
        Returns: boolean;
      };
      register_order_item_actual_weight: {
        Args: { _item_id: string; _actual_grams: number; _approved?: boolean | null };
        Returns: Json;
      };
      search_products: {
        Args: {
          _available?: boolean;
          _brands?: string[];
          _cats?: string[];
          _diets?: string[];
          _limit?: number;
          _max?: number | null;
          _min?: number | null;
          _offers?: boolean;
          _offset?: number;
          _q?: string;
          _sort?: string;
          _subcats?: string[];
          _units?: string[];
        };
        Returns: {
          brand: string;
          category_name: string | null;
          category_slug: string;
          default_grams: number | null;
          description: string | null;
          ean: string | null;
          emoji: string;
          external_id: string | null;
          gluten_free: boolean | null;
          high_protein: boolean | null;
          id: string;
          image_url: string | null;
          images: string[];
          ingredients: string | null;
          lactose_free: boolean | null;
          manufacturer: string | null;
          min_increment_grams: number | null;
          name: string;
          net_content: string | null;
          notes: string | null;
          nutrition: string | null;
          old_price: number | null;
          organic: boolean | null;
          origin: string | null;
          pack_qty: number | null;
          popularity: number;
          price: number;
          price_per_kg: number | null;
          related_ids: string[];
          sale_mode: string;
          short_description: string | null;
          sku: string | null;
          slug: string | null;
          stock: number | null;
          storage_info: string | null;
          store_id: string | null;
          subcategory: string | null;
          total_count: number;
          unit: string;
          vegan: boolean | null;
          volume_unit: string | null;
          volume_value: number | null;
          weight_tolerance_percent: number | null;
          weight_unit: string | null;
          weight_value: number | null;
        }[];
      };
      slot_availability: {
        Args: { _from: string; _to: string };
        Returns: {
          day: string;
          remaining: number;
          slot_id: string;
        }[];
      };
    };
    Enums: {
      app_role: "admin" | "user";
    };
    CompositeTypes: {
      [_ in never]: never;
    };
  };
};

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">;

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">];

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R;
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] & DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R;
      }
      ? R
      : never
    : never;

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    keyof DefaultSchema["Tables"] | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I;
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I;
      }
      ? I
      : never
    : never;

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    keyof DefaultSchema["Tables"] | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U;
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U;
      }
      ? U
      : never
    : never;

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    keyof DefaultSchema["Enums"] | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never;

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    keyof DefaultSchema["CompositeTypes"] | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals;
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals;
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never;

export const Constants = {
  public: {
    Enums: {
      app_role: ["admin", "user"],
    },
  },
} as const;
