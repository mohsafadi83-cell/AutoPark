import {
  classifyLocation,
  cleanIp,
  detectClientApp,
  parseDeviceInfo,
} from './request-context';

describe('RequestContext telemetry parsing', () => {
  it('cleans IPv6-mapped IPv4 and X-Forwarded-For chains', () => {
    expect(cleanIp('::ffff:192.168.0.45')).toBe('192.168.0.45');
    expect(cleanIp('46.185.128.10, 192.168.0.1')).toBe('46.185.128.10');
    expect(cleanIp('::1')).toBe('127.0.0.1');
  });

  it('classifies on-site LAN vs remote public IP vs explicit location', () => {
    expect(classifyLocation('192.168.0.55')).toBe('Company LAN — On-Site (192.168.0.55)');
    expect(classifyLocation('46.185.128.10')).toBe('External Network — Remote (46.185.128.10)');
    expect(classifyLocation('127.0.0.1')).toBe('Company Server (Localhost 127.0.0.1)');
    expect(classifyLocation('46.185.128.10', 'Amman, Jordan (31.9539, 35.9106)')).toBe(
      'Amman, Jordan (31.9539, 35.9106)',
    );
  });

  it('detects iPhone, Android Mobile, Windows PC, and Mac Laptop from User-Agent', () => {
    expect(
      parseDeviceInfo(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
      ),
    ).toEqual({ deviceType: 'Mobile', deviceName: 'iPhone (Safari)' });

    expect(
      parseDeviceInfo(
        'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36',
      ),
    ).toEqual({ deviceType: 'Mobile', deviceName: 'SM-S918B (Chrome)' });

    expect(
      parseDeviceInfo(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 Edg/124.0',
      ),
    ).toEqual({ deviceType: 'PC / Laptop', deviceName: 'Windows PC (Edge)' });

    expect(
      parseDeviceInfo(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
      ),
    ).toEqual({ deviceType: 'Laptop / PC', deviceName: 'Mac (Safari)' });
  });

  it('prefers explicit Desktop EXE headers when provided', () => {
    expect(parseDeviceInfo('', 'PC / Desktop', 'TECHNO-PC01 (Windows)')).toEqual({
      deviceType: 'PC / Desktop',
      deviceName: 'TECHNO-PC01 (Windows)',
    });
    expect(detectClientApp('AutoPark Desktop (EXE)', 'desktop', null, '')).toBe(
      'AutoPark Desktop (EXE)',
    );
    expect(detectClientApp(null, 'mobile', 'http://46.185.128.165:3000/mobile/', '')).toBe(
      'AutoPark Mobile Web (PWA)',
    );
  });
});
