const License = require('../models/License');
const ActivationLog = require('../models/ActivationLog');
const forge = require('node-forge');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const mailService = require('../services/mailService');

// Load Private Key with safety check
let privateKey;
try {
    const keyPath = path.join(__dirname, '../keys/private_key.pem');
    if (fs.existsSync(keyPath)) {
        const privateKeyPem = fs.readFileSync(keyPath, 'utf8');
        privateKey = forge.pki.privateKeyFromPem(privateKeyPem);
    }
} catch (err) {
    console.error('❌ CRITICAL: Failed to load RSA Private Key. Licenses cannot be signed.');
}

const logActivity = async (req, license, action, status, message) => {
    try {
        await ActivationLog.create({
            licenseKey: license ? license.key : (req.body.licenseKey || 'UNKNOWN'),
            hwid: req.body.hwid || 'UNKNOWN',
            ipAddress: req.ip,
            action,
            status,
            message,
            userEmail: license ? license.customerEmail : null,
            organizationName: license ? license.organizationName : null
        });
    } catch (err) {
        console.error('Logging error:', err);
    }
};

function parseDevices(license) {
    let list = license.devices;
    if (typeof list === 'string') {
        try { list = JSON.parse(list); } catch { list = []; }
    }
    if (!Array.isArray(list)) list = [];
    if (license.hwid && !list.some((d) => d.hwid === license.hwid)) {
        list.unshift({
            hwid: license.hwid,
            firstSeen: license.activatedAt || new Date().toISOString(),
            lastSeen: new Date().toISOString(),
            label: 'Primary'
        });
    }
    return list;
}

function signCertificate(license, targetHwid, now = new Date()) {
    const payload = JSON.stringify({
        licenseKey: license.key,
        hwid: targetHwid,
        expiry: license.expiry,
        graceDays: license.graceDays ?? 7,
        maxDevices: license.maxDevices ?? 1,
        plan: license.planType,
        issuedAt: now.toISOString(),
        serverTime: now.toISOString()
    });

    const md = forge.md.sha256.create();
    md.update(payload, 'utf8');
    const signature = forge.util.encode64(privateKey.sign(md));
    return { payload, signature };
}

function generateSecureKey() {
    const seg = () => crypto.randomBytes(3).toString('hex').toUpperCase().slice(0, 4);
    return `POS-${seg()}-${seg()}-${seg()}`;
}

/**
 * Validates the license, enforces multi-device seat limits, and signs a certificate.
 */
exports.activate = async (req, res) => {
    const { licenseKey, hwid, deviceLabel } = req.body;

    if (!licenseKey || !hwid) {
        return res.status(400).json({ success: false, message: 'License key and Hardware ID are required.' });
    }

    try {
        const license = await License.findOne({ where: { key: String(licenseKey).trim() } });

        if (!license) {
            await logActivity(req, null, 'activate', 'failure', 'License key not found');
            return res.status(404).json({ success: false, message: 'License key not found. Please check your spelling.' });
        }

        if (license.status === 'revoked') {
            await logActivity(req, license, 'activate', 'failure', 'License revoked');
            return res.status(403).json({ success: false, message: 'This license has been revoked. Contact support.' });
        }

        const now = new Date();
        if (license.expiry && new Date(license.expiry) < now) {
            license.status = 'expired';
            await license.save();
            await logActivity(req, license, 'activate', 'failure', 'License expired');
            return res.status(403).json({
                success: false,
                expired: true,
                message: 'Your license expired on ' + new Date(license.expiry).toLocaleDateString()
            });
        }

        const devices = parseDevices(license);
        const maxDevices = Math.max(1, Number(license.maxDevices) || 1);
        const existingIdx = devices.findIndex((d) => d.hwid === hwid);

        if (existingIdx >= 0) {
            devices[existingIdx].lastSeen = now.toISOString();
            if (deviceLabel) devices[existingIdx].label = String(deviceLabel).slice(0, 64);
        } else {
            if (devices.length >= maxDevices) {
                await logActivity(req, license, 'activate', 'failure', `Device limit reached (${devices.length}/${maxDevices})`);
                return res.status(403).json({
                    success: false,
                    message: `Device limit reached (${devices.length}/${maxDevices} active). Reset a device or upgrade seats.`
                });
            }
            devices.push({
                hwid,
                firstSeen: now.toISOString(),
                lastSeen: now.toISOString(),
                label: deviceLabel ? String(deviceLabel).slice(0, 64) : `Device ${devices.length + 1}`
            });
        }

        if (!license.hwid) license.hwid = hwid;
        if (!license.activatedAt) license.activatedAt = now;
        license.devices = devices;
        license.status = 'active';
        await license.save();

        if (!privateKey) {
            return res.status(500).json({ success: false, message: 'Server configuration error (Keys missing).' });
        }

        const certificate = signCertificate(license, hwid, now);

        await logActivity(req, license, 'activate', 'success', `Activated (${devices.length}/${maxDevices} seats)`);
        console.log(`✅ Activated: ${licenseKey} for HWID: ${hwid} (${devices.length}/${maxDevices})`);
        return res.json({ success: true, certificate, serverTime: now.toISOString() });
    } catch (error) {
        console.error('Activation error:', error);
        return res.status(500).json({ success: false, message: 'Internal server error during activation.' });
    }
};

/**
 * Periodically re-signs a certificate to update local state (renewals, expiry, clock sync).
 */
exports.sync = async (req, res) => {
    const { licenseKey, hwid } = req.body;

    if (!licenseKey || !hwid) return res.status(400).json({ success: false, message: 'Missing key or HWID.' });

    try {
        const license = await License.findOne({ where: { key: String(licenseKey).trim() } });

        if (!license || license.status === 'revoked') {
            await logActivity(req, license, 'sync', 'failure', 'Invalid or revoked license');
            return res.status(403).json({ success: false, message: 'Invalid or revoked license.' });
        }

        const devices = parseDevices(license);
        const deviceIdx = devices.findIndex((d) => d.hwid === hwid);
        if (deviceIdx === -1) {
            await logActivity(req, license, 'sync', 'failure', 'Device not registered on this license');
            return res.status(403).json({ success: false, message: 'Device not authorized for this license.' });
        }

        const now = new Date();
        if (license.expiry && new Date(license.expiry) < now) {
            if (license.status !== 'expired') {
                license.status = 'expired';
                await license.save();
            }
            await logActivity(req, license, 'sync', 'failure', 'License expired');
            return res.status(403).json({
                success: false,
                expired: true,
                message: 'Subscription expired on ' + new Date(license.expiry).toLocaleDateString()
            });
        }

        if (license.status !== 'active') {
            await logActivity(req, license, 'sync', 'failure', `License status is ${license.status}`);
            return res.status(403).json({ success: false, message: 'License is not active.' });
        }

        if (!privateKey) {
            return res.status(500).json({ success: false, message: 'Server keys missing.' });
        }

        devices[deviceIdx].lastSeen = now.toISOString();
        license.devices = devices;
        await license.save();

        const certificate = signCertificate(license, hwid, now);
        await logActivity(req, license, 'sync', 'success', 'License synced successfully');
        return res.json({ success: true, certificate, serverTime: now.toISOString() });
    } catch (error) {
        console.error('Sync error:', error);
        return res.status(500).json({ success: false, message: 'Sync failed.' });
    }
};

exports.list = async (req, res) => {
    try {
        const licenses = await License.findAll({
            order: [['createdAt', 'DESC']],
            limit: 1000
        });
        return res.json({ success: true, licenses });
    } catch (err) {
        console.error('List error:', err);
        return res.status(500).json({ success: false, message: 'Failed to fetch licenses.' });
    }
};

exports.generate = async (req, res) => {
    const { organizationName, userCount, email, planType, billingCycle, expiryMonths, maxDevices, graceDays } = req.body;

    if (!email) return res.status(400).json({ success: false, message: 'Customer email is required.' });
    if (!organizationName) return res.status(400).json({ success: false, message: 'Organization name is required.' });

    const keys = [];
    const isLifetime = billingCycle === 'Lifetime';
    let expiry = null;
    if (!isLifetime) {
        expiry = new Date();
        expiry.setMonth(expiry.getMonth() + (parseInt(expiryMonths, 10) || 12));
    }

    try {
        const count = parseInt(userCount || 1, 10);
        const batchCount = Math.min(Math.max(1, count), 100);
        const seats = Math.max(1, Math.min(parseInt(maxDevices || 1, 10), 100));
        const grace = Math.max(0, Math.min(parseInt(graceDays ?? 7, 10), 30));

        for (let i = 0; i < batchCount; i++) {
            const key = generateSecureKey();
            await License.create({
                key,
                organizationName,
                customerEmail: email,
                planType: planType || 'Essentials',
                billingCycle: billingCycle || 'Yearly',
                maxDevices: seats,
                devices: [],
                graceDays: grace,
                expiry,
                status: 'pending'
            });
            keys.push(key);
        }

        console.log(`🎁 Generated ${batchCount} keys (${seats} device seat(s) each) for ${organizationName} (${email})`);
        await mailService.sendLicenseEmail(email, keys, planType || 'Essentials', organizationName, new Date());
        return res.json({ success: true, keys });
    } catch (err) {
        console.error('Generation error:', err);
        return res.status(500).json({ success: false, message: 'Failed to generate keys.' });
    }
};

exports.reset = async (req, res) => {
    const { licenseKey, hwid } = req.body;

    if (!licenseKey) return res.status(400).json({ success: false, message: 'License key is required.' });

    try {
        const license = await License.findOne({ where: { key: licenseKey } });
        if (!license) return res.status(404).json({ success: false, message: 'License key not found.' });

        if (hwid) {
            const remaining = parseDevices(license).filter((d) => d.hwid !== hwid);
            license.devices = remaining;
            if (license.hwid === hwid) {
                license.hwid = remaining[0]?.hwid || null;
            }
            if (remaining.length === 0) license.status = 'pending';
            await license.save();
            await logActivity(req, license, 'reset', 'success', `Removed device ${hwid}`);
            return res.json({ success: true, message: `Device removed. Remaining active devices: ${remaining.length}.` });
        }

        license.hwid = null;
        license.devices = [];
        license.status = 'pending';
        await license.save();
        await logActivity(req, license, 'reset', 'success', 'All hardware locks reset');
        console.log(`🔄 Reset all HWIDs for: ${licenseKey}`);
        return res.json({ success: true, message: 'Hardware ID reset successfully. Customer can now activate on new device(s).' });
    } catch (err) {
        console.error('Reset error:', err);
        return res.status(500).json({ success: false, message: 'Failed to reset hardware lock.' });
    }
};

exports.revoke = async (req, res) => {
    const { licenseKey, revoked = true } = req.body;
    if (!licenseKey) return res.status(400).json({ success: false, message: 'License key is required.' });

    try {
        const license = await License.findOne({ where: { key: licenseKey } });
        if (!license) return res.status(404).json({ success: false, message: 'License key not found.' });

        if (revoked) {
            license.status = 'revoked';
        } else {
            const isExpired = license.expiry && new Date(license.expiry) < new Date();
            license.status = isExpired ? 'expired' : (license.hwid ? 'active' : 'pending');
        }
        await license.save();
        await logActivity(req, license, revoked ? 'revoke' : 'restore', 'success', `Status set to ${license.status}`);
        return res.json({ success: true, status: license.status, message: `License ${revoked ? 'revoked' : 'restored'}.` });
    } catch (err) {
        console.error('Revoke error:', err);
        return res.status(500).json({ success: false, message: 'Failed to update license status.' });
    }
};

exports.updateSeats = async (req, res) => {
    const { licenseKey, maxDevices } = req.body;
    const seats = parseInt(maxDevices, 10);
    if (!licenseKey || !seats || seats < 1 || seats > 100) {
        return res.status(400).json({ success: false, message: 'Valid licenseKey and maxDevices (1-100) required.' });
    }

    try {
        const license = await License.findOne({ where: { key: licenseKey } });
        if (!license) return res.status(404).json({ success: false, message: 'License key not found.' });

        license.maxDevices = seats;
        await license.save();
        await logActivity(req, license, 'seats', 'success', `Updated maxDevices to ${seats}`);
        return res.json({ success: true, maxDevices: seats, message: `Device seat limit updated to ${seats}.` });
    } catch (err) {
        console.error('Update seats error:', err);
        return res.status(500).json({ success: false, message: 'Failed to update seat limit.' });
    }
};

exports.renew = async (req, res) => {
    const { licenseKey, additionalMonths, lifetime } = req.body;

    if (!licenseKey) {
        return res.status(400).json({ success: false, message: 'License key is required.' });
    }

    try {
        const license = await License.findOne({ where: { key: licenseKey } });

        if (!license) {
            return res.status(404).json({ success: false, message: 'License key not found.' });
        }

        if (license.status === 'revoked') {
            return res.status(403).json({ success: false, message: 'Cannot renew a revoked license.' });
        }

        const previousExpiry = license.expiry;

        if (lifetime === true) {
            license.expiry = null;
            license.billingCycle = 'Lifetime';
            license.status = 'active';
            await license.save();

            await logActivity(req, license, 'renew', 'success',
                `License upgraded to Lifetime. Previous expiry: ${previousExpiry ? new Date(previousExpiry).toLocaleDateString() : 'N/A'}`
            );
            return res.json({
                success: true,
                message: 'License upgraded to Lifetime successfully.',
                newExpiry: null,
                previousExpiry: previousExpiry
            });
        }

        const months = parseInt(additionalMonths, 10) || 12;
        if (months < 1 || months > 120) {
            return res.status(400).json({ success: false, message: 'Additional months must be between 1 and 120.' });
        }

        const baseDate = (license.expiry && new Date(license.expiry) > new Date())
            ? new Date(license.expiry)
            : new Date();

        baseDate.setMonth(baseDate.getMonth() + months);

        license.expiry = baseDate;
        license.status = 'active';
        await license.save();

        await logActivity(req, license, 'renew', 'success',
            `License renewed for ${months} month(s). Previous expiry: ${previousExpiry ? new Date(previousExpiry).toLocaleDateString() : 'N/A'} -> New expiry: ${baseDate.toLocaleDateString()}`
        );

        return res.json({
            success: true,
            message: `License renewed successfully for ${months} month(s).`,
            newExpiry: baseDate.toISOString(),
            previousExpiry: previousExpiry
        });
    } catch (err) {
        console.error('Renewal error:', err);
        return res.status(500).json({ success: false, message: 'Failed to renew license.' });
    }
};

exports.renewalHistory = async (req, res) => {
    try {
        const [licenses, logs] = await Promise.all([
            License.findAll({ order: [['createdAt', 'ASC']] }),
            ActivationLog.findAll({
                where: { action: ['activate', 'renew'] },
                order: [['createdAt', 'ASC']]
            })
        ]);

        const logsByKey = {};
        logs.forEach(log => {
            if (!logsByKey[log.licenseKey]) logsByKey[log.licenseKey] = [];
            logsByKey[log.licenseKey].push(log);
        });

        const history = licenses.map(lic => {
            const events = (logsByKey[lic.key] || []).map(log => ({
                date: log.createdAt,
                action: log.action,
                status: log.status,
                message: log.message || '',
                ipAddress: log.ipAddress || 'N/A'
            }));

            const renewalCount = events.filter(e => e.action === 'renew' && e.status === 'success').length;
            const firstActivation = events.find(e => e.action === 'activate' && e.status === 'success');

            return {
                key: lic.key,
                organizationName: lic.organizationName || 'Individual',
                customerEmail: lic.customerEmail,
                planType: lic.planType,
                billingCycle: lic.billingCycle,
                maxDevices: lic.maxDevices ?? 1,
                devices: parseDevices(lic),
                status: lic.status,
                hwid: lic.hwid,
                createdAt: lic.createdAt,
                activatedAt: lic.activatedAt || (firstActivation ? firstActivation.date : null),
                expiry: lic.expiry,
                renewalCount,
                events
            };
        });

        const totalRenewals = history.reduce((sum, l) => sum + l.renewalCount, 0);
        const expiringSoon = history.filter(l => {
            if (!l.expiry) return false;
            const daysLeft = Math.ceil((new Date(l.expiry) - new Date()) / (1000 * 60 * 60 * 24));
            return daysLeft >= 0 && daysLeft <= 30;
        }).length;

        return res.json({
            success: true,
            summary: {
                totalLicenses: licenses.length,
                totalRenewals,
                expiringSoon,
                activeLicenses: licenses.filter(l => l.status === 'active').length,
                lifetimeLicenses: licenses.filter(l => l.billingCycle === 'Lifetime').length
            },
            history
        });
    } catch (err) {
        console.error('Renewal history error:', err);
        return res.status(500).json({ success: false, message: 'Failed to fetch renewal history.' });
    }
};

exports.logs = async (req, res) => {
    try {
        const logs = await ActivationLog.findAll({
            order: [['createdAt', 'DESC']],
            limit: 1000
        });
        return res.json({ success: true, logs });
    } catch (err) {
        console.error('Logs fetch error:', err);
        return res.status(500).json({ success: false, message: 'Failed to fetch logs.' });
    }
};

exports.getLicenseLogs = async (req, res) => {
    try {
        const { key } = req.params;
        const logs = await ActivationLog.findAll({
            where: { licenseKey: key },
            order: [['createdAt', 'DESC']]
        });
        return res.json({ success: true, logs });
    } catch (err) {
        console.error('License logs fetch error:', err);
        return res.status(500).json({ success: false, message: 'Failed to fetch license logs.' });
    }
};

exports.remove = async (req, res) => {
    const { licenseKey } = req.body;
    if (!licenseKey) return res.status(400).json({ success: false, message: 'License key is required.' });

    try {
        const license = await License.findOne({ where: { key: licenseKey } });
        if (!license) return res.status(404).json({ success: false, message: 'License key not found.' });

        await logActivity(req, license, 'delete', 'success', `Deleted license ${licenseKey}`);
        await license.destroy();
        return res.json({ success: true, message: `License ${licenseKey} deleted.` });
    } catch (err) {
        console.error('Delete license error:', err);
        return res.status(500).json({ success: false, message: 'Failed to delete license.' });
    }
};
