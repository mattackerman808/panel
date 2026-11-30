import assert from 'node:assert/strict';
import { test } from 'node:test';
import { thermostat } from './home-assistant.js';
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
