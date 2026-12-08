import { createRemoteJWKSet, errors, jwtVerify } from 'jose';
import { Injectable, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { AppEnvService } from '@/libs/config/app-env.service';

const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000;

@Injectable()
export class OidcJwksClientService {
  private cachedJwks: ReturnType<typeof createRemoteJWKSet> | null = null;
  private cacheExpiresAt = 0;

  constructor(private readonly appEnv: AppEnvService) {}

  get jwksUrl(): string {
    return new URL('/jwks', this.appEnv.OIDC_ISSUER).toString();
  }

  async verifyAccessToken(
    token: string,
    audience?: string,
  ): Promise<{
    payload: Awaited<ReturnType<typeof jwtVerify>>['payload'];
  }> {
    const expectedAudience = audience ?? this.appEnv.OIDC_DEFAULT_RESOURCE;

    try {
      return await jwtVerify(token, this.getVerifier(), {
        issuer: this.appEnv.OIDC_ISSUER,
        audience: expectedAudience,
        algorithms: ['RS256'],
        requiredClaims: ['sub', 'exp'],
      });
    } catch (error) {
      if (
        error instanceof errors.JWTExpired ||
        error instanceof errors.JWTClaimValidationFailed ||
        error instanceof errors.JWTInvalid ||
        error instanceof errors.JWSInvalid ||
        error instanceof errors.JWSSignatureVerificationFailed ||
        error instanceof errors.JOSEAlgNotAllowed ||
        error instanceof errors.JWKSNoMatchingKey
      ) {
        throw new UnauthorizedException('Invalid or expired token');
      }
      throw new ServiceUnavailableException('OIDC token verification unavailable');
    }
  }

  invalidateCache(): void {
    this.cachedJwks = null;
    this.cacheExpiresAt = 0;
  }

  private getVerifier(): ReturnType<typeof createRemoteJWKSet> {
    if (this.cachedJwks && Date.now() < this.cacheExpiresAt) {
      return this.cachedJwks;
    }

    this.cachedJwks = createRemoteJWKSet(new URL(this.jwksUrl), { timeoutDuration: 5000, cooldownDuration: 30000, cacheMaxAge: DEFAULT_CACHE_TTL_MS });
    this.cacheExpiresAt = Date.now() + DEFAULT_CACHE_TTL_MS;
    return this.cachedJwks;
  }

}
