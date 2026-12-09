import { INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { RepricerApiKeyController } from './repricer-api-key.controller';
import { RepricerService } from './repricer.service';

describe('GET /api/repricer/export-api-key', () => {
  let app: INestApplication;
  const exportForApiKey = jest.fn(async () => ({ readOnly: true, skus: [] }));
  const OLD_ENV = process.env;

  beforeAll(async () => {
    process.env = {
      ...OLD_ENV,
      SELLERBUNKER_API_KEY: 'test-key',
      SELLERBUNKER_API_ORG_ID: 'org-own',
    };
    const mod = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true })],
      controllers: [RepricerApiKeyController],
      providers: [{ provide: RepricerService, useValue: { exportForApiKey } }],
    }).compile();
    app = mod.createNestApplication();
    app.setGlobalPrefix('api');
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    process.env = OLD_ENV;
  });

  beforeEach(() => exportForApiKey.mockClear());

  it('rejects requests without the API key', async () => {
    await request(app.getHttpServer())
      .get('/api/repricer/export-api-key')
      .expect(401);
    await request(app.getHttpServer())
      .get('/api/repricer/export-api-key')
      .set('x-api-key', 'wrong')
      .expect(401);
    expect(exportForApiKey).not.toHaveBeenCalled();
  });

  it('uses the configured org (not caller input) and clamps take', async () => {
    const res = await request(app.getHttpServer())
      .get('/api/repricer/export-api-key?take=99999&orgId=someone-else')
      .set('x-api-key', 'test-key')
      .expect(200);
    expect(res.body.readOnly).toBe(true);
    expect(exportForApiKey).toHaveBeenCalledWith('org-own', {
      take: 500,
      cursor: null,
      enabledOnly: false,
    });
  });

  it('rejects a malformed cursor', async () => {
    await request(app.getHttpServer())
      .get("/api/repricer/export-api-key?cursor=';drop")
      .set('x-api-key', 'test-key')
      .expect(400);
  });
});
