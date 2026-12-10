export interface AuthUser {
  id: string;
  email?: string;
  role: string;
  isAdmin: boolean;
}

export type ChannelType = "group" | "dm" | "public";

export interface Channel {
  id: string;
  name: string;
  type: ChannelType;
  created_by: string;
  metadata: Record<string, any>;
  created_at: string;
  updated_at: string;
}

export interface ChannelMember {
  channel_id: string;
  user_id: string;
  role: "admin" | "member";
  joined_at: string;
  email?: string;
}

export interface ChannelMessage {
  id: string;
  channel_id: string;
  user_id: string;
  content: string;
  metadata: Record<string, any> | null;
  edited_at: string | null;
  deleted_at: string | null;
  created_at: string;
  sender_email?: string;
}
