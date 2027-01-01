import { isLwaSecretExpiredMessage } from './lwa-secret-alert.service';

describe('isLwaSecretExpiredMessage', () => {
  it('detects the Amazon expired-secret response', () => {
    expect(
      isLwaSecretExpiredMessage(
        'SP-API request failed: GET /finances/v0/financialEvents (403) {"errors":[{"details":"The LWA secret token you provided has expired."}]}',
      ),
    ).toBe(true);
  });

  it('ignores unrelated Amazon errors', () => {
    expect(isLwaSecretExpiredMessage('SP-API request failed: GET /orders/v0/orders (429)')).toBe(
      false,
    );
  });
});
