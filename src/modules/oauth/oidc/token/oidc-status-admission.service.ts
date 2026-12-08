import { HttpException, HttpStatus, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { AppEnvService } from '@/libs/config/app-env.service';

@Injectable()
export class OidcStatusAdmissionService {
  private windowStart = performance.now();
  private attempts = 0;
  private inFlight = 0;

  constructor(private readonly env: AppEnvService) {}

  async run<T>(operation: () => Promise<T>): Promise<T> {
    const now = performance.now();
    if (now - this.windowStart >= 60_000) {
      this.windowStart = now;
      this.attempts = 0;
    }
    if (this.attempts >= this.env.OIDC_STATUS_MAX_REQUESTS_PER_MINUTE) {
      throw new HttpException('Access token status rate limit exceeded', HttpStatus.TOO_MANY_REQUESTS);
    }
    if (this.inFlight >= this.env.OIDC_STATUS_MAX_IN_FLIGHT) {
      throw new ServiceUnavailableException('Access token status capacity exceeded');
    }
    this.attempts += 1;
    this.inFlight += 1;
    try {
      return await operation();
    } finally {
      this.inFlight -= 1;
    }
  }
}
