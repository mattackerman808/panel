import assert from 'node:assert/strict';
import { test } from 'node:test';
import { thermostat, thermostatHistory } from './home-assistant.js';
test('normalizes climate values without coercing absent readings or forwarding attributes', () => {
    const result = thermostat({ entity_id: 'climate.test', state: 'heat_cool', last_updated: '2026-11-16T12:00:00Z', attributes: {
            friendly_name: 'Ecobee', current_temperature: 0, temperature: '72', target_temp_low: 18, target_temp_high: 23,
            current_humidity: 45, hvac_action: 'idle', temperature_unit: '°C', secret: 'do-not-publish',
        } });
    assert.equal(result.temperature, 0);
    assert.equal(result.target, null);
    assert.equal(result.targetLow, 18);
    assert.equal(result.targetHigh, 23);
    assert.equal(result.unit, '°C');
    assert.ok(!JSON.stringify(result).includes('do-not-publish'));
});
test('unavailable readings never expose retained attribute values', () => {
    const result = thermostat({ entity_id: 'climate.test', state: 'unavailable', attributes: { current_temperature: 72, temperature: 70, current_humidity: 50 } });
    assert.equal(result.temperature, null);
    assert.equal(result.target, null);
    assert.equal(result.humidity, null);
});
test('rejects unrelated and malformed entities', () => {
    for (const input of [null, {}, { entity_id: 'sensor.test', state: '20' }])
        assert.throws(() => thermostat(input));
});

test('recorder history preserves attribute changes and gaps, and exposes only configured entities', () => {
    const from = Date.parse('2026-11-16T12:00:00Z');
    const to = from + 600_000;
    const id = 'climate.test';
    const state = (delta: number, value: string, temperature: number, humidity: number, action: string, entity = id) => ({
        entity_id: entity,
        last_changed: '2026-11-16T10:00:00Z',
        last_updated: new Date(from + delta).toISOString(),
        state: value,
        attributes: { current_temperature: temperature, current_humidity: humidity, hvac_action: action, secret: 'omit-me' },
    });
    const history = thermostatHistory([
        [
            state(-30_000, 'heat', 68, 42, 'idle'),
            state(30_000, 'heat', 68, 42, 'idle'),
            state(90_000, 'heat', 69, 44, 'heating'),
            state(180_000, 'unavailable', 69, 44, 'heating'),
            state(240_000, 'heat', 69, 44, 'idle'),
        ],
        [state(60_000, 'heat', 75, 55, 'idle', 'climate.unrelated')],
    ], [id], from, to);
    assert.deepEqual(Object.keys(history.entities), [id]);
    assert.deepEqual(history.entities[id]?.map(({ ts, temperature, humidity, action }) => [ts, temperature, humidity, action]), [
        [from, 68, 42, 'idle'],
        [from + 90_000, 69, 44, 'heating'],
        [from + 180_000, null, null, null],
        [from + 240_000, 69, 44, 'idle'],
    ]);
    assert.ok(!JSON.stringify(history).includes('omit-me'));
});
