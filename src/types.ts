export type Upstream = {
  id: string;
  name: string;
  group: string;
  base_url: string;
  api_key: string;
  weight: number;
  priority: number;
  is_active: 0 | 1;
  healthy: 0 | 1;
  health_check_path: string;
  consecutive_success: number;
  consecutive_404: number;
  unhealthy_at: string | null;
  last_health_check: string | null;
  last_error: string;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
};

export type Group = {
  name: string;
  api_key: string;
  description: string;
  created_at: string;
  updated_at: string;
};

export type UpstreamUpdate = Pick<
  Upstream,
  'name' | 'base_url' | 'api_key' | 'weight' | 'priority' | 'is_active' | 'group' | 'health_check_path'
>;
