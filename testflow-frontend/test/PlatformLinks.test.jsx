import { describe, expect, test } from 'vitest';
import { isSafeHttpUrl } from '../src/utils/platformLinks';

describe('isSafeHttpUrl', () => {
    test('aceita apenas links http/https sem credenciais embutidas', () => {
        expect(isSafeHttpUrl('https://redmine.example.test/issues/123')).toBe(true);
        expect(isSafeHttpUrl('http://mantis.example.test/view.php?id=42')).toBe(true);
        expect(isSafeHttpUrl('https://usuario:senha@host.example.test/ticket')).toBe(false);
        expect(isSafeHttpUrl('https://usuario@host.example.test/ticket')).toBe(false);
        expect(isSafeHttpUrl('https://:senha@host.example.test/ticket')).toBe(false);
        expect(isSafeHttpUrl('javascript:alert(1)')).toBe(false);
        expect(isSafeHttpUrl('data:text/html,ok')).toBe(false);
        expect(isSafeHttpUrl('')).toBe(false);
    });
});
