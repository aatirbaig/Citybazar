import { forbidden } from '../common/errors';

/** Authenticated request context. Every service call receives one. */
export class AuthContext {
  constructor(
    public readonly orgId: string,
    public readonly userId: string,
    public readonly username: string,
    /** permission code -> set of location ids, or '*' for all locations */
    private readonly grants: Map<string, Set<string>>,
    public readonly sessionId: string,
    public readonly ip?: string,
  ) {}

  has(permission: string, locationId?: string | null): boolean {
    const g = this.grants.get(permission);
    if (!g) return false;
    if (g.has('*')) return true;
    return locationId ? g.has(locationId) : false;
  }

  hasAnywhere(permission: string): boolean {
    return (this.grants.get(permission)?.size ?? 0) > 0;
  }

  require(permission: string, locationId?: string | null): void {
    if (!this.has(permission, locationId)) {
      throw forbidden(`Missing permission ${permission}${locationId ? ' for this location' : ''}`);
    }
  }

  /** Location ids the user may act on for a permission; null means all. */
  locationsFor(permission: string): string[] | null {
    const g = this.grants.get(permission);
    if (!g) return [];
    return g.has('*') ? null : [...g];
  }

  get permissions(): string[] {
    return [...this.grants.keys()].sort();
  }
}
