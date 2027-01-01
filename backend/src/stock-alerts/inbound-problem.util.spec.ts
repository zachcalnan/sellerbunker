import { countInboundProblems, listInboundProblems } from './inbound-problem.util';

const NOW = new Date('2027-01-01T17:00:00Z');

describe('listInboundProblems', () => {
  it('counts an open overdue shipment once when duplicate logins disagree on received qty', () => {
    const problems = listInboundProblems(
      [
        {
          shipmentId: 'FBA15MZKR2TB',
          shipmentStatus: 'CHECKED_IN',
          deliveryDate: '2026-12-05T23:59:00Z',
          updatedAt: '2027-01-01T04:19:47Z',
          itemLines: [
            { sellerSku: 'WG-FSVU-P85J', fnsku: 'X002G35AON', quantityShipped: 10, quantityReceived: 0 },
          ],
        },
        {
          shipmentId: 'FBA15MZKR2TB',
          shipmentStatus: 'CHECKED_IN',
          deliveryDate: '2026-12-05T23:59:00Z',
          updatedAt: '2027-01-01T16:18:02Z',
          itemLines: [
            { sellerSku: 'WG-FSVU-P85J', fnsku: 'X002G35AON', quantityShipped: 10, quantityReceived: 10 },
          ],
        },
      ],
      NOW,
    );
    expect(problems).toEqual([]);
  });

  it('counts a closed short shipment from the last 30 days and ignores old closed receipts', () => {
    expect(
      countInboundProblems(
        [
          {
            shipmentId: 'FBA-RECENT-SHORT',
            shipmentStatus: 'CLOSED',
            lastUpdatedDate: '2026-12-20T00:00:00Z',
            itemLines: [
              { sellerSku: 'SKU-A', quantityShipped: 8, quantityReceived: 5 },
            ],
          },
          {
            shipmentId: 'FBA-OLD-FULL',
            shipmentStatus: 'CLOSED',
            lastUpdatedDate: '2026-10-01T00:00:00Z',
            itemLines: [
              { sellerSku: 'SKU-B', quantityShipped: 8, quantityReceived: 8 },
            ],
          },
          {
            shipmentId: 'FBA-OLD-SHORT',
            shipmentStatus: 'CLOSED',
            lastUpdatedDate: '2026-10-01T00:00:00Z',
            itemLines: [
              { sellerSku: 'SKU-C', quantityShipped: 8, quantityReceived: 3 },
            ],
          },
        ],
        NOW,
      ),
    ).toBe(1);
  });

  it('does not list a late receiving shipment whose units were all received', () => {
    expect(
      listInboundProblems(
        [
          {
            shipmentId: 'FBA15N210CV6',
            shipmentStatus: 'RECEIVING',
            deliveryDate: '2026-12-12T23:59:00Z',
            itemLines: [
              { sellerSku: 'N9-46CZ-2Z3N', quantityShipped: 40, quantityReceived: 40 },
              { sellerSku: '2X-3FLE-04T0', quantityShipped: 1, quantityReceived: 1 },
            ],
          },
        ],
        NOW,
      ),
    ).toEqual([]);
  });

  it('does not count an open shipment that is not yet overdue', () => {
    expect(
      countInboundProblems(
        [
          {
            shipmentId: 'FBA-NEW',
            shipmentStatus: 'SHIPPED',
            deliveryDate: '2026-12-28T00:00:00Z',
            itemLines: [
              { sellerSku: 'SKU-D', quantityShipped: 4, quantityReceived: 0 },
            ],
          },
        ],
        NOW,
      ),
    ).toBe(0);
  });
});
