const Clinic = require('../models/Clinic');
const IndependentLab = require('../models/IndependentLab');
const User = require('../models/User');
const Patient = require('../models/Patient');
const ExternalLabRequest = require('../models/ExternalLabRequest');
const PromoCode = require('../models/PromoCode');
const SystemConfig = require('../models/SystemConfig');
const SupportTicket = require('../models/SupportTicket');
const SubscriptionPayment = require('../models/SubscriptionPayment');
const SubscriptionPlan = require('../models/SubscriptionPlan');
const Razorpay = require('razorpay');
const crypto = require('crypto');
const { sendEmail } = require('../utils/send_email');
const { encrypt, decrypt } = require('../utils/crypto_helper');

// Helper to get or initialize system config
const getOrCreateConfig = async () => {
    let config = await SystemConfig.findOne();
    if (!config) {
        config = await SystemConfig.create({
            isMaintenanceMode: false,
            isSubscriptionEnforced: false,
            superadminEmail: 'appointory@gmail.com'
        });
    } else if (!config.superadminEmail) {
        config.superadminEmail = 'appointory@gmail.com';
        await config.save();
    }
    return config;
};

// GET /api/superadmin/facilities
exports.getFacilities = async (req, res) => {
    try {
        const clinics = await Clinic.find().sort({ createdAt: -1 });
        const labs = await IndependentLab.find().sort({ createdAt: -1 });
        const allPayments = await SubscriptionPayment.find().populate('facilityId').sort({ createdAt: -1 });
        const payments = allPayments.filter(p => p.status === 'captured');

        const clinicsData = await Promise.all(clinics.map(async (c) => {
            const staffCount = await User.countDocuments({ clinicId: c._id });
            const patientCount = await Patient.countDocuments({ visitedClinics: c._id });
            
            // Total revenue contributed by this clinic
            const facilityPayments = payments.filter(p => p.facilityId && p.facilityId._id.toString() === c._id.toString());
            const revenueContributed = facilityPayments.reduce((acc, p) => acc + p.amount, 0);

            return {
                ...c.toObject(),
                staffCount,
                patientCount,
                revenueContributed
            };
        }));

        const labsData = await Promise.all(labs.map(async (l) => {
            const reportCount = await ExternalLabRequest.countDocuments({ labId: l._id });
            const staffCount = 1; // Standalone tech
            
            // Total revenue contributed by this lab
            const facilityPayments = payments.filter(p => p.facilityId && p.facilityId._id.toString() === l._id.toString());
            const revenueContributed = facilityPayments.reduce((acc, p) => acc + p.amount, 0);

            return {
                ...l.toObject(),
                staffCount,
                reportCount,
                revenueContributed
            };
        }));

        const totalRevenue = payments.reduce((acc, p) => acc + p.amount, 0);
        const activeClinicsSubscribers = clinics.filter(c => c.subscriptionExpiresAt && new Date(c.subscriptionExpiresAt) > new Date()).length;
        const activeLabsSubscribers = labs.filter(l => l.subscriptionExpiresAt && new Date(l.subscriptionExpiresAt) > new Date()).length;

        res.status(200).json({
            success: true,
            clinics: clinicsData,
            labs: labsData,
            payments: allPayments,
            totalRevenue,
            activeSubscribersCount: activeClinicsSubscribers + activeLabsSubscribers
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// DELETE /api/superadmin/subscription/payment/:id
exports.deleteSubscriptionPayment = async (req, res) => {
    try {
        const { id } = req.params;
        const payment = await SubscriptionPayment.findByIdAndDelete(id);
        if (!payment) {
            return res.status(404).json({ success: false, message: 'Payment record not found' });
        }
        res.status(200).json({ success: true, message: 'Subscription payment transaction record deleted successfully.' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// PATCH /api/superadmin/facility/:id/premium
exports.togglePremium = async (req, res) => {
    try {
        const { id } = req.params;
        const { type } = req.body; // 'clinic' or 'lab'

        if (type === 'clinic') {
            const clinic = await Clinic.findById(id);
            if (!clinic) return res.status(404).json({ success: false, message: 'Clinic not found' });
            clinic.isPremium = !clinic.isPremium;
            await clinic.save();
            return res.status(200).json({ success: true, isPremium: clinic.isPremium });
        } else {
            const lab = await IndependentLab.findById(id);
            if (!lab) return res.status(404).json({ success: false, message: 'Lab not found' });
            lab.isPremium = !lab.isPremium;
            await lab.save();
            return res.status(200).json({ success: true, isPremium: lab.isPremium });
        }
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// PATCH /api/superadmin/facility/:id/network
exports.toggleNetwork = async (req, res) => {
    try {
        const { id } = req.params;
        const { type } = req.body; // 'clinic' or 'lab'

        if (type === 'clinic') {
            const clinic = await Clinic.findById(id);
            if (!clinic) return res.status(404).json({ success: false, message: 'Clinic not found' });
            clinic.showOnNetwork = clinic.showOnNetwork === false ? true : false;
            await clinic.save();
            return res.status(200).json({ success: true, showOnNetwork: clinic.showOnNetwork });
        } else {
            const lab = await IndependentLab.findById(id);
            if (!lab) return res.status(404).json({ success: false, message: 'Lab not found' });
            lab.showOnNetwork = lab.showOnNetwork === false ? true : false;
            await lab.save();
            return res.status(200).json({ success: true, showOnNetwork: lab.showOnNetwork });
        }
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// POST /api/superadmin/facility/:id/gift-subscription
exports.giftSubscription = async (req, res) => {
    try {
        const { id } = req.params;
        const { type, months } = req.body; // type: 'clinic'|'lab', months: 1|2

        const additionMs = months * 30 * 24 * 60 * 60 * 1000;
        let expiresAt = new Date(Date.now() + additionMs);

        if (type === 'clinic') {
            const clinic = await Clinic.findById(id);
            if (!clinic) return res.status(404).json({ success: false, message: 'Clinic not found' });
            
            if (clinic.subscriptionExpiresAt && clinic.subscriptionExpiresAt > new Date()) {
                expiresAt = new Date(clinic.subscriptionExpiresAt.getTime() + additionMs);
            }
            clinic.subscriptionExpiresAt = expiresAt;
            if (clinic.subscriptionPlan === 'free') {
                clinic.subscriptionPlan = 'clinic-only';
            }
            await clinic.save();
        } else {
            const lab = await IndependentLab.findById(id);
            if (!lab) return res.status(404).json({ success: false, message: 'Lab not found' });
            
            if (lab.subscriptionExpiresAt && lab.subscriptionExpiresAt > new Date()) {
                expiresAt = new Date(lab.subscriptionExpiresAt.getTime() + additionMs);
            }
            lab.subscriptionExpiresAt = expiresAt;
            if (lab.subscriptionPlan === 'free') {
                lab.subscriptionPlan = 'independent-lab';
            }
            await lab.save();
        }

        res.status(200).json({ success: true, message: `Gifted ${months} months subscription successfully!`, expiresAt });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// PATCH /api/superadmin/facility/:id/subscription-price
exports.setSubscriptionPrice = async (req, res) => {
    try {
        const { id } = req.params;
        const { type, customSubscriptionPrice } = req.body;

        if (type === 'clinic') {
            const clinic = await Clinic.findByIdAndUpdate(id, { customSubscriptionPrice }, { returnDocument: 'after' });
            if (!clinic) return res.status(404).json({ success: false, message: 'Clinic not found' });
        } else {
            const lab = await IndependentLab.findByIdAndUpdate(id, { customSubscriptionPrice }, { returnDocument: 'after' });
            if (!lab) return res.status(404).json({ success: false, message: 'Lab not found' });
        }

        res.status(200).json({ success: true, message: 'Custom subscription price set successfully!' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// DELETE /api/superadmin/facility/:id
exports.deleteFacility = async (req, res) => {
    try {
        const { id } = req.params;
        const { type } = req.query;

        const LabConnection = require('../models/LabConnection');
        const ExternalLabRequest = require('../models/ExternalLabRequest');

        if (type === 'clinic') {
            await Clinic.findByIdAndDelete(id);
            // Delete all clinic users (doctors, receptionists, etc.)
            await User.deleteMany({ clinicId: id });
            // Clean up clinic connections and test requests
            await LabConnection.deleteMany({ clinicId: id });
            await ExternalLabRequest.deleteMany({ clinicId: id });
        } else {
            await IndependentLab.findByIdAndDelete(id);
            // Clean up lab connections and test requests
            await LabConnection.deleteMany({ labId: id });
            await ExternalLabRequest.deleteMany({ labId: id });
        }

        res.status(200).json({ success: true, message: 'Facility and all related staff and records removed successfully.' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// PATCH /api/superadmin/facility/:id/active
exports.toggleActive = async (req, res) => {
    try {
        const { id } = req.params;
        const { type } = req.body; // 'clinic' or 'lab'

        if (type === 'clinic') {
            const clinic = await Clinic.findById(id);
            if (!clinic) return res.status(404).json({ success: false, message: 'Clinic not found' });
            clinic.isActive = !clinic.isActive;
            await clinic.save();
            return res.status(200).json({ success: true, isActive: clinic.isActive, message: `Clinic status set to ${clinic.isActive ? 'Active' : 'Temporarily Closed'}` });
        } else {
            const lab = await IndependentLab.findById(id);
            if (!lab) return res.status(404).json({ success: false, message: 'Lab not found' });
            lab.isActive = !lab.isActive;
            await lab.save();
            return res.status(200).json({ success: true, isActive: lab.isActive, message: `Lab status set to ${lab.isActive ? 'Active' : 'Temporarily Closed'}` });
        }
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// GET /api/superadmin/config
exports.getSystemConfig = async (req, res) => {
    try {
        const config = await getOrCreateConfig();
        res.status(200).json({ success: true, data: config });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
// PATCH /api/superadmin/config
exports.updateSystemConfig = async (req, res) => {
    try {
        const { 
            isMaintenanceMode, 
            maintenanceMessage, 
            isSubscriptionEnforced,
            trialPeriodDays,
            legacyDiscountPercentage,
            legacyDiscountThresholdDays,
            legacyCutoffDate,
            legacyDiscountStartDate,
            legacyDiscountEndDate,
            legacyDiscountLabel,
            taxRatePercentage,
            isGstEnabled,
            gstNumber,
            cgstRatePercentage,
            sgstRatePercentage,
            igstRatePercentage,
            gstState,
            gstStateCode,
            smtpHost,
            smtpPort,
            smtpUser,
            smtpPass,
            smtpSecure,
            superadminEmail,
            tutorialVideos
        } = req.body;
        const config = await getOrCreateConfig();

        if (isMaintenanceMode !== undefined) config.isMaintenanceMode = isMaintenanceMode;
        if (maintenanceMessage !== undefined) config.maintenanceMessage = maintenanceMessage;
        if (isSubscriptionEnforced !== undefined) config.isSubscriptionEnforced = isSubscriptionEnforced;
        if (trialPeriodDays !== undefined) config.trialPeriodDays = trialPeriodDays;
        if (legacyDiscountPercentage !== undefined) config.legacyDiscountPercentage = legacyDiscountPercentage;
        if (legacyDiscountThresholdDays !== undefined) config.legacyDiscountThresholdDays = legacyDiscountThresholdDays;
        if (legacyCutoffDate !== undefined) config.legacyCutoffDate = legacyCutoffDate;
        if (legacyDiscountStartDate !== undefined) config.legacyDiscountStartDate = legacyDiscountStartDate;
        if (legacyDiscountEndDate !== undefined) config.legacyDiscountEndDate = legacyDiscountEndDate;
        if (legacyDiscountLabel !== undefined) config.legacyDiscountLabel = legacyDiscountLabel;
        if (taxRatePercentage !== undefined) config.taxRatePercentage = taxRatePercentage;
        if (isGstEnabled !== undefined) config.isGstEnabled = isGstEnabled;
        if (gstNumber !== undefined) config.gstNumber = gstNumber;
        if (cgstRatePercentage !== undefined) config.cgstRatePercentage = cgstRatePercentage;
        if (sgstRatePercentage !== undefined) config.sgstRatePercentage = sgstRatePercentage;
        if (igstRatePercentage !== undefined) config.igstRatePercentage = igstRatePercentage;
        if (gstState !== undefined) config.gstState = gstState;
        if (gstStateCode !== undefined) config.gstStateCode = gstStateCode;
        if (smtpHost !== undefined) config.smtpHost = smtpHost;
        if (smtpPort !== undefined) config.smtpPort = smtpPort;
        if (smtpUser !== undefined) config.smtpUser = smtpUser;
        if (smtpPass !== undefined && smtpPass !== '') {
            const decrypted = decrypt(smtpPass);
            config.smtpPass = (decrypted !== smtpPass) ? smtpPass : encrypt(smtpPass);
        }
        if (smtpSecure !== undefined) config.smtpSecure = smtpSecure;
        if (superadminEmail !== undefined) config.superadminEmail = superadminEmail;
        if (tutorialVideos && typeof tutorialVideos === 'object') {
            config.tutorialVideos = {
                doctor: typeof tutorialVideos.doctor === 'string' ? tutorialVideos.doctor.trim() : (config.tutorialVideos?.doctor || ''),
                clinic: typeof tutorialVideos.clinic === 'string' ? tutorialVideos.clinic.trim() : (config.tutorialVideos?.clinic || ''),
                receptionist: typeof tutorialVideos.receptionist === 'string' ? tutorialVideos.receptionist.trim() : (config.tutorialVideos?.receptionist || ''),
                lab: typeof tutorialVideos.lab === 'string' ? tutorialVideos.lab.trim() : (config.tutorialVideos?.lab || ''),
                patient: typeof tutorialVideos.patient === 'string' ? tutorialVideos.patient.trim() : (config.tutorialVideos?.patient || '')
            };
        }

        await config.save();
        res.status(200).json({ success: true, data: config });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// GET /api/superadmin/config/public (Public lookup for login pages/frontends)
exports.getPublicConfig = async (req, res) => {
    try {
        const config = await getOrCreateConfig();
        const videos = config.tutorialVideos || {};
        res.status(200).json({
            success: true,
            isMaintenanceMode: config.isMaintenanceMode,
            maintenanceMessage: config.maintenanceMessage,
            isSubscriptionEnforced: config.isSubscriptionEnforced,
            superadminEmail: config.superadminEmail || 'appointory@gmail.com',
            tutorialVideos: {
                doctor: videos.doctor ?? 'https://youtu.be/PId0XCUW-nI?si=d-b5SdvY5vcPpvif',
                clinic: videos.clinic ?? '',
                receptionist: videos.receptionist ?? '',
                lab: videos.lab ?? '',
                patient: videos.patient ?? ''
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// GET /api/superadmin/tickets
exports.getTickets = async (req, res) => {
    try {
        const tickets = await SupportTicket.find().sort({ createdAt: -1 });
        res.status(200).json({ success: true, data: tickets });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
// PATCH /api/superadmin/tickets/:id/resolve
exports.resolveTicket = async (req, res) => {
    try {
        const { id } = req.params;
        const { resolutionText } = req.body;
        const ticket = await SupportTicket.findById(id);
        if (!ticket) return res.status(404).json({ success: false, message: 'Ticket not found' });

        ticket.status = 'resolved';
        ticket.resolutionText = resolutionText || 'Your ticket has been resolved.';
        await ticket.save();

        const { sendResolutionEmail } = require('../utils/send_email');
        sendResolutionEmail(ticket, ticket.resolutionText).catch(err => console.error('Failed to send resolution email:', err.message));

        res.status(200).json({ success: true, message: 'Ticket resolved and user notified.', data: ticket });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// POST /api/superadmin/tickets/create (Called by clinic/lab to report issues)
exports.createTicket = async (req, res) => {
    try {
        const { senderName, senderEmail, facilityType, facilityName, subject, message } = req.body;
        const ticket = await SupportTicket.create({
            senderName,
            senderEmail: senderEmail || 'help.appointory@gmail.com',
            facilityType,
            facilityName,
            subject,
            message
        });

        const config = await SystemConfig.findOne();
        const superadminEmail = (config && config.superadminEmail) ? config.superadminEmail : 'appointory@gmail.com';

        const { sendSupportConfirmationEmail } = require('../utils/send_email');
        sendSupportConfirmationEmail(ticket, superadminEmail).catch(err => console.error('Failed to send support confirmation email:', err.message));

        res.status(201).json({ success: true, message: 'Support request sent successfully!', data: ticket });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};
// Promo code endpoints
exports.getPromoCodes = async (req, res) => {
    try {
        const promos = await PromoCode.find().sort({ createdAt: -1 });
        res.status(200).json({ success: true, data: promos });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

exports.createPromoCode = async (req, res) => {
    try {
        const { code, discountPercentage, expiryDate } = req.body;
        const promo = await PromoCode.create({ code, discountPercentage, expiryDate });
        res.status(201).json({ success: true, data: promo });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

exports.deletePromoCode = async (req, res) => {
    try {
        const { id } = req.params;
        await PromoCode.findByIdAndDelete(id);
        res.status(200).json({ success: true, message: 'Promo code deleted' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// POST /api/superadmin/subscription/checkout
exports.generateRazorpayOrder = async (req, res) => {
    try {
        const { plan, promoCode } = req.body;
        let facilityId, facilityType, facilityModel, name, createdAt, customSubscriptionPrice;

        if (req.user && req.user.clinicId) {
            facilityId = req.user.clinicId;
            facilityType = 'clinic';
            facilityModel = 'Clinic';
            const clinic = await Clinic.findById(facilityId);
            if (!clinic) return res.status(404).json({ success: false, message: 'Clinic not found' });
            name = clinic.name;
            createdAt = clinic.createdAt;
            customSubscriptionPrice = clinic.customSubscriptionPrice;
        } else if (req.lab && req.lab.id) {
            facilityId = req.lab.id;
            facilityType = 'lab';
            facilityModel = 'IndependentLab';
            const lab = await IndependentLab.findById(facilityId);
            if (!lab) return res.status(404).json({ success: false, message: 'Lab not found' });
            name = lab.labName;
            createdAt = lab.createdAt;
            customSubscriptionPrice = lab.customSubscriptionPrice;
        } else {
            return res.status(400).json({ success: false, message: 'Invalid facility context' });
        }

        // 1. Calculate Base Price
        let basePrice = 0;
        const planDoc = await SubscriptionPlan.findOne({ key: plan });
        
        if (customSubscriptionPrice !== undefined && customSubscriptionPrice !== null) {
            basePrice = customSubscriptionPrice;
        } else if (planDoc) {
            basePrice = planDoc.price;
        } else {
            // Fallback for legacy plans if they aren't in DB yet
            if (plan === 'clinic-only') basePrice = 1000;
            else if (plan === 'clinic-lab-combined') basePrice = 1800;
            else if (plan === 'independent-lab') basePrice = 1200;
            else return res.status(400).json({ success: false, message: 'Invalid plan selected' });
        }

        let finalPrice = basePrice;
        let discountDetails = [];

        // 2. Old User Discount using SystemConfig settings
        const SystemConfig = require('../models/SystemConfig');
        const systemConfig = await SystemConfig.findOne();
        const legacyDiscountPct = systemConfig ? (systemConfig.legacyDiscountPercentage ?? 20) : 20;
        const legacyThresholdDays = systemConfig ? (systemConfig.legacyDiscountThresholdDays ?? 30) : 30;
        const legacyCutoff = systemConfig ? systemConfig.legacyCutoffDate : null;
        const legacyStart = systemConfig ? systemConfig.legacyDiscountStartDate : null;
        const legacyEnd = systemConfig ? systemConfig.legacyDiscountEndDate : null;

        let isOldUser = false;
        if (legacyCutoff) {
            isOldUser = new Date(createdAt) < new Date(legacyCutoff);
        } else {
            isOldUser = (Date.now() - new Date(createdAt).getTime()) > legacyThresholdDays * 24 * 60 * 60 * 1000;
        }
        
        let isLegacyDiscountActive = true;
        const now = new Date();
        if (legacyStart && now < new Date(legacyStart)) isLegacyDiscountActive = false;
        if (legacyEnd && now > new Date(legacyEnd)) isLegacyDiscountActive = false;

        const legacyDiscountLabel = systemConfig ? (systemConfig.legacyDiscountLabel || 'Legacy User Discount') : 'Legacy User Discount';

        if (isOldUser && isLegacyDiscountActive && legacyDiscountPct > 0) {
            const oldUserDiscount = basePrice * (legacyDiscountPct / 100);
            finalPrice -= oldUserDiscount;
            discountDetails.push({ name: `${legacyDiscountLabel} (${legacyDiscountPct}%)`, amount: oldUserDiscount });
        }

        // 3. Promo Code Discount
        if (promoCode) {
            const codeObj = await PromoCode.findOne({ code: promoCode.toUpperCase(), isActive: true });
            if (codeObj && new Date(codeObj.expiryDate) > new Date()) {
                const promoDiscount = finalPrice * (codeObj.discountPercentage / 100);
                finalPrice -= promoDiscount;
                discountDetails.push({ name: `Promo Code: ${codeObj.code} (${codeObj.discountPercentage}%)`, amount: promoDiscount });
            } else {
                return res.status(400).json({ success: false, message: 'Invalid or expired promo code' });
            }
        }

        // Safety minimum price
        if (finalPrice < 0) finalPrice = 0;

        // 4. Create Razorpay Order
        const amountPaise = Math.round(finalPrice * 100);
        const orderId = `order_mock_${Math.random().toString(36).substring(2, 15)}`;

        let order = {
            id: orderId,
            amount: amountPaise,
            currency: 'INR',
            status: 'created'
        };

        const keyId = process.env.RAZORPAY_KEY_ID;
        const keySecret = process.env.RAZORPAY_KEY_SECRET;

        if (keyId && keySecret && keyId !== 'mock_key' && keySecret !== 'mock_secret') {
            try {
                const razorpay = new Razorpay({ key_id: keyId, key_secret: keySecret });
                order = await razorpay.orders.create({
                    amount: amountPaise,
                    currency: 'INR',
                    receipt: `receipt_${facilityId}_${Date.now()}`
                });
            } catch (err) {
                console.error('⚠️ Razorpay order creation failed:', err.message);
                if (process.env.NODE_ENV === 'production') {
                    return res.status(502).json({
                        success: false,
                        message: 'Payment gateway service is currently unavailable. Please try again later.'
                    });
                }
            }
        } else if (process.env.NODE_ENV === 'production') {
            return res.status(500).json({
                success: false,
                message: 'Payment gateway credentials not configured on server.'
            });
        }

        // Create Payment Record
        await SubscriptionPayment.create({
            facilityId,
            facilityType,
            facilityModel,
            amount: finalPrice,
            currency: 'INR',
            status: 'created',
            razorpayOrderId: order.id,
            plan
        });

        res.status(200).json({
            success: true,
            orderId: order.id,
            amount: finalPrice,
            amountPaise,
            discountDetails,
            keyId: keyId || 'mock_key'
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// POST /api/superadmin/subscription/verify
exports.verifyRazorpayPayment = async (req, res) => {
    try {
        const { razorpayOrderId, razorpayPaymentId, razorpaySignature } = req.body;

        const payment = await SubscriptionPayment.findOne({ razorpayOrderId });
        if (!payment) {
            return res.status(404).json({ success: false, message: 'Subscription order record not found' });
        }

        const isProduction = process.env.NODE_ENV === 'production';
        const keySecret = process.env.RAZORPAY_KEY_SECRET;

        if (isProduction) {
            if (razorpayOrderId.startsWith('order_mock_') || !keySecret || keySecret === 'mock_secret') {
                return res.status(400).json({ success: false, message: 'Invalid payment order or gateway unconfigured in production.' });
            }
            if (!razorpaySignature || !razorpayPaymentId) {
                return res.status(400).json({ success: false, message: 'Missing payment verification signature or ID.' });
            }
            const shasum = crypto.createHmac('sha256', keySecret);
            shasum.update(`${razorpayOrderId}|${razorpayPaymentId}`);
            const digest = shasum.digest('hex');
            
            let isValidSig = false;
            try {
                const bufDigest = Buffer.from(digest, 'hex');
                const bufSig = Buffer.from(razorpaySignature, 'hex');
                isValidSig = bufDigest.length === bufSig.length && crypto.timingSafeEqual(bufDigest, bufSig);
            } catch (_) {
                isValidSig = false;
            }

            if (!isValidSig) {
                payment.status = 'failed';
                await payment.save();
                return res.status(400).json({ success: false, message: 'Payment verification failed. Invalid signature.' });
            }
        } else {
            const isMock = razorpayOrderId.startsWith('order_mock_') || !keySecret || keySecret === 'mock_secret';
            if (!isMock) {
                // Verify signature timing-safely
                const shasum = crypto.createHmac('sha256', keySecret);
                shasum.update(`${razorpayOrderId}|${razorpayPaymentId}`);
                const digest = shasum.digest('hex');
                let isValidSig = false;
                try {
                    const bufDigest = Buffer.from(digest, 'hex');
                    const bufSig = Buffer.from(razorpaySignature, 'hex');
                    isValidSig = bufDigest.length === bufSig.length && crypto.timingSafeEqual(bufDigest, bufSig);
                } catch (_) {
                    isValidSig = false;
                }

                if (!isValidSig) {
                    payment.status = 'failed';
                    await payment.save();
                    return res.status(400).json({ success: false, message: 'Payment verification failed. Invalid signature.' });
                }
            }
        }

        // Update payment status
        payment.status = 'captured';
        payment.razorpayPaymentId = razorpayPaymentId || `pay_mock_${Math.random().toString(36).substring(2, 10)}`;
        payment.razorpaySignature = razorpaySignature || 'mock_signature';
        await payment.save();

        // Calculate and set subscription expiration date
        const planDoc = await SubscriptionPlan.findOne({ key: payment.plan });
        const durationDays = planDoc ? planDoc.durationDays : 30; // fallback to 30 days
        const additionMs = durationDays * 24 * 60 * 60 * 1000;
        let expiresAt = new Date(Date.now() + additionMs);

        const serviceType = planDoc ? planDoc.serviceType : 'full';
        const servicesToActivate = serviceType === 'full'
            ? ['billing', 'messaging', 'appointments', 'lab-connect', 'analytics', 'health-locker']
            : (serviceType === 'bundle' ? (planDoc.includedServices || []) : [serviceType]);

        const updateServicesArray = (facility) => {
            if (!facility.activeServices) facility.activeServices = [];
            servicesToActivate.forEach(svc => {
                const existingIdx = facility.activeServices.findIndex(s => s.service === svc);
                let svcExpires = new Date(Date.now() + additionMs);
                if (existingIdx >= 0 && facility.activeServices[existingIdx].expiresAt > new Date()) {
                    svcExpires = new Date(facility.activeServices[existingIdx].expiresAt.getTime() + additionMs);
                }
                if (existingIdx >= 0) {
                    facility.activeServices[existingIdx].expiresAt = svcExpires;
                    facility.activeServices[existingIdx].planId = planDoc ? planDoc._id : null;
                } else {
                    facility.activeServices.push({
                        service: svc,
                        activatedAt: new Date(),
                        expiresAt: svcExpires,
                        planId: planDoc ? planDoc._id : null
                    });
                }
            });
        };

        let facilityName = '';
        let facilityEmail = '';
        let facilityCode = '';
        let facilityAddress = '';

        if (payment.facilityType === 'clinic') {
            const clinic = await Clinic.findById(payment.facilityId);
            if (!clinic) return res.status(404).json({ success: false, message: 'Clinic not found' });

            if (serviceType === 'full') {
                if (clinic.subscriptionExpiresAt && clinic.subscriptionExpiresAt > new Date()) {
                    expiresAt = new Date(clinic.subscriptionExpiresAt.getTime() + additionMs);
                }
                clinic.subscriptionExpiresAt = expiresAt;
                clinic.subscriptionPlan = payment.plan;
            }
            updateServicesArray(clinic);
            clinic.isPremium = true;
            await clinic.save();
            facilityName = clinic.name;
            facilityEmail = clinic.email;
            if (!facilityEmail) {
                const clinicAdmin = await User.findOne({ clinicId: clinic._id, role: 'admin' });
                facilityEmail = clinicAdmin?.email || '';
            }
            facilityCode = clinic.clinicCode;
            facilityAddress = clinic.address || '';
        } else {
            const lab = await IndependentLab.findById(payment.facilityId);
            if (!lab) return res.status(404).json({ success: false, message: 'Lab not found' });

            if (serviceType === 'full') {
                if (lab.subscriptionExpiresAt && lab.subscriptionExpiresAt > new Date()) {
                    expiresAt = new Date(lab.subscriptionExpiresAt.getTime() + additionMs);
                }
                lab.subscriptionExpiresAt = expiresAt;
                lab.subscriptionPlan = payment.plan;
            }
            updateServicesArray(lab);
            lab.isPremium = true;
            await lab.save();
            facilityName = lab.labName;
            facilityEmail = lab.email;
            facilityCode = lab.labCode;
            facilityAddress = lab.address || '';
        }

        // Calculate Tax & Charges Breakdown dynamically using SystemConfig
        const configDoc = await getOrCreateConfig();
        const totalAmount = payment.amount;

        let taxRate = configDoc.taxRatePercentage ?? 18;
        let isLocalState = false;
        let cgstRate = 0;
        let sgstRate = 0;
        let igstRate = 0;
        let cgstAmount = 0;
        let sgstAmount = 0;
        let igstAmount = 0;
        let subtotal = totalAmount;
        let taxAmount = 0;

        if (configDoc.isGstEnabled) {
            const configuredState = configDoc.gstState || 'India';
            isLocalState = facilityAddress && configuredState && facilityAddress.toLowerCase().includes(configuredState.toLowerCase());

            if (isLocalState) {
                cgstRate = configDoc.cgstRatePercentage ?? 9;
                sgstRate = configDoc.sgstRatePercentage ?? 9;
                taxRate = cgstRate + sgstRate;
                subtotal = Math.round((totalAmount / (1 + taxRate / 100)) * 100) / 100;
                cgstAmount = Math.round((subtotal * (cgstRate / 100)) * 100) / 100;
                sgstAmount = Math.round((subtotal * (sgstRate / 100)) * 100) / 100;
                taxAmount = Math.round((cgstAmount + sgstAmount) * 100) / 100;
            } else {
                igstRate = configDoc.igstRatePercentage ?? 18;
                taxRate = igstRate;
                subtotal = Math.round((totalAmount / (1 + taxRate / 100)) * 100) / 100;
                igstAmount = Math.round((totalAmount - subtotal) * 100) / 100;
                taxAmount = igstAmount;
            }
        } else {
            subtotal = totalAmount;
            taxAmount = 0;
        }

        // Send detailed invoice email
        if (facilityEmail) {
            try {
                const subject = `📄 Appointory Premium Subscription Invoice - ${payment.razorpayOrderId}`;
                const html = `
                    <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; max-width: 600px; margin: 0 auto; padding: 25px; border: 1px solid #e2e8f0; border-radius: 16px; background-color: #ffffff; box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.05);">
                        <div style="text-align: center; padding-bottom: 20px; border-bottom: 2px dashed #cbd5e1;">
                            <h2 style="color: #0F766E; margin: 0; font-size: 24px;">Appointory Premium Receipt</h2>
                            <p style="color: #64748b; font-size: 13px; margin: 5px 0 0 0;">Transaction Invoice & Plan Breakdown</p>
                        </div>

                        <div style="margin: 20px 0;">
                            <p style="font-size: 14px; color: #334155; margin: 0 0 10px 0;">Dear <strong>${facilityName}</strong>,</p>
                            <p style="font-size: 14px; color: #334155; line-height: 1.6; margin: 0;">Thank you for your payment. Your Appointory Premium Subscription has been successfully updated on our ledger.</p>
                        </div>

                        <div style="background-color: #f8fafc; border-radius: 12px; padding: 15px; margin-bottom: 20px; border: 1px solid #f1f5f9;">
                            <table style="width: 100%; font-size: 13px; color: #475569; border-collapse: collapse;">
                                <tr>
                                    <td style="padding: 6px 0; font-weight: 600; color: #64748b;">Order ID:</td>
                                    <td style="padding: 6px 0; text-align: right; font-family: monospace; font-weight: bold; color: #334155;">${payment.razorpayOrderId}</td>
                                </tr>
                                <tr>
                                    <td style="padding: 6px 0; font-weight: 600; color: #64748b;">Payment ID:</td>
                                    <td style="padding: 6px 0; text-align: right; font-family: monospace; color: #475569;">${payment.razorpayPaymentId || 'N/A'}</td>
                                </tr>
                                <tr>
                                    <td style="padding: 6px 0; font-weight: 600; color: #64748b;">Billing Date:</td>
                                    <td style="padding: 6px 0; text-align: right; color: #475569;">${new Date(payment.billingDate).toLocaleString()}</td>
                                </tr>
                                <tr>
                                    <td style="padding: 6px 0; font-weight: 600; color: #64748b;">Subscription Plan:</td>
                                    <td style="padding: 6px 0; text-align: right; font-weight: 800; color: #0F766E; text-transform: uppercase;">${payment.plan}</td>
                                </tr>
                                <tr>
                                    <td style="padding: 6px 0; font-weight: 600; color: #64748b;">Premium Expiry:</td>
                                    <td style="padding: 6px 0; text-align: right; font-weight: bold; color: #e11d48;">${new Date(expiresAt).toLocaleDateString()}</td>
                                </tr>
                            </table>
                        </div>

                        <div style="border-top: 1px solid #f1f5f9; padding-top: 15px;">
                            <h4 style="color: #334155; margin: 0 0 10px 0; font-size: 14px; font-weight: bold; text-transform: uppercase; letter-spacing: 0.5px;">Charge Details</h4>
                            <table style="width: 100%; font-size: 13px; color: #475569;">
                                <tr>
                                    <td style="padding: 4px 0;">Base Subscription Cost:</td>
                                    <td style="padding: 4px 0; text-align: right; font-weight: 600;">₹${subtotal.toLocaleString(undefined, { minimumFractionDigits: 2 })}</td>
                                </tr>
                                ${configDoc.isGstEnabled ? (
                                    isLocalState ? `
                                        <tr>
                                            <td style="padding: 4px 0;">Central GST (CGST ${cgstRate}%):</td>
                                            <td style="padding: 4px 0; text-align: right; font-weight: 600;">₹${cgstAmount.toLocaleString(undefined, { minimumFractionDigits: 2 })}</td>
                                        </tr>
                                        <tr>
                                            <td style="padding: 4px 0;">State GST (SGST ${sgstRate}%):</td>
                                            <td style="padding: 4px 0; text-align: right; font-weight: 600;">₹${sgstAmount.toLocaleString(undefined, { minimumFractionDigits: 2 })}</td>
                                        </tr>
                                    ` : `
                                        <tr>
                                            <td style="padding: 4px 0;">Integrated GST (IGST ${igstRate}%):</td>
                                            <td style="padding: 4px 0; text-align: right; font-weight: 600;">₹${igstAmount.toLocaleString(undefined, { minimumFractionDigits: 2 })}</td>
                                        </tr>
                                    `
                                ) : `
                                    <tr>
                                        <td style="padding: 4px 0;">GST / Service Tax (Disabled):</td>
                                        <td style="padding: 4px 0; text-align: right; font-weight: 600;">₹0.00</td>
                                    </tr>
                                `}
                                <tr style="font-size: 15px; font-weight: bold; color: #0F766E;">
                                    <td style="padding: 10px 0 0 0; border-top: 1px dashed #cbd5e1;">Total Paid Amount:</td>
                                    <td style="padding: 10px 0 0 0; border-top: 1px dashed #cbd5e1; text-align: right; font-size: 16px;">₹${totalAmount.toLocaleString(undefined, { minimumFractionDigits: 2 })}</td>
                                </tr>
                            </table>
                        </div>

                        <div style="margin-top: 30px; text-align: center; font-size: 11px; color: #94a3b8; border-top: 1px solid #f1f5f9; padding-top: 15px; line-height: 1.5;">
                            <p style="margin: 0 0 3px 0;">This is an automated subscription receipt for your Appointory account.</p>
                            <p style="margin: 0;">For queries or support, reach out to us at <strong>theintelliverse@gmail.com</strong></p>
                        </div>
                    </div>
                `;

                // Generate PDF invoice buffer
                const { generateInvoicePdf } = require('../utils/invoice_generator');
                const pdfBuffer = await generateInvoicePdf({
                    facilityName,
                    facilityType: payment.facilityType,
                    facilityCode,
                    facilityEmail,
                    facilityAddress,
                    orderId: payment.razorpayOrderId,
                    paymentId: payment.razorpayPaymentId || 'N/A',
                    billingDate: payment.billingDate,
                    plan: payment.plan,
                    expiresAt,
                    subtotal,
                    taxRate,
                    taxAmount,
                    totalAmount,
                    isGstEnabled: configDoc.isGstEnabled,
                    gstNumber: configDoc.gstNumber,
                    cgstRate,
                    sgstRate,
                    igstRate,
                    cgstAmount,
                    sgstAmount,
                    igstAmount,
                    isLocalState,
                    gstState: configDoc.gstState,
                    gstStateCode: configDoc.gstStateCode
                });

                const attachments = [
                    {
                        filename: `Invoice_${payment.razorpayOrderId}.pdf`,
                        content: pdfBuffer
                    }
                ];

                await sendEmail(facilityEmail, subject, html, attachments);
            } catch (emailErr) {
                console.error('⚠️ Failed to send payment receipt email:', emailErr.message);
            }
        }

        res.status(200).json({
            success: true,
            message: 'Subscription payment verified and updated successfully!',
            expiresAt
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// PATCH /api/superadmin/update-credentials
exports.updateCredentials = async (req, res) => {
    try {
        const { email, password } = req.body;
        const user = await User.findById(req.user.id);
        if (!user) return res.status(404).json({ success: false, message: 'Superadmin not found' });

        if (email) user.email = email;
        if (password) {
            const { hashPassword } = require('../utils/auth_helper');
            user.password = await hashPassword(password);
        }
        await user.save();
        res.status(200).json({ success: true, message: 'Credentials updated successfully!' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// GET /api/superadmin/subscription/history
exports.getFacilityBillingHistory = async (req, res) => {
    try {
        const facilityId = req.user ? req.user.clinicId : req.lab.id;
        const payments = await SubscriptionPayment.find({ facilityId }).sort({ billingDate: -1 });
        res.status(200).json({ success: true, data: payments });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// --- SUBSCRIPTION PLANS CRUD ---

// GET /api/superadmin/plans (Admin only)
exports.getPlans = async (req, res) => {
    try {
        const plans = await SubscriptionPlan.find().sort({ createdAt: -1 });
        res.status(200).json({ success: true, data: plans });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// GET /api/superadmin/plans/public (Public / Clients)
exports.getPublicPlans = async (req, res) => {
    try {
        const plans = await SubscriptionPlan.find({ isActive: true, isCustomPlan: false }).sort({ price: 1 });
        res.status(200).json({ success: true, data: plans });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// POST /api/superadmin/plans (Admin only)
exports.createPlan = async (req, res) => {
    try {
        const { name, key, price, durationDays, facilityType, features, trafficLimits, isCustomPlan, isActive, serviceType, includedServices } = req.body;
        const plan = await SubscriptionPlan.create({
            name, key, price, durationDays, facilityType, features, trafficLimits, isCustomPlan, isActive,
            serviceType: serviceType || 'full',
            includedServices: includedServices || []
        });
        res.status(201).json({ success: true, data: plan });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// PUT /api/superadmin/plans/:id (Admin only)
exports.updatePlan = async (req, res) => {
    try {
        const { id } = req.params;
        const updatedPlan = await SubscriptionPlan.findByIdAndUpdate(id, req.body, { returnDocument: 'after' });
        if (!updatedPlan) return res.status(404).json({ success: false, message: 'Plan not found' });
        res.status(200).json({ success: true, data: updatedPlan });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// DELETE /api/superadmin/plans/:id (Admin only)
exports.deletePlan = async (req, res) => {
    try {
        const { id } = req.params;
        await SubscriptionPlan.findByIdAndDelete(id);
        res.status(200).json({ success: true, message: 'Subscription plan deleted' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// GET /api/superadmin/service-catalog
exports.getServiceCatalog = async (req, res) => {
    try {
        const SERVICES = [
            { key: 'billing', name: 'Patient Invoicing & Billing', description: 'Create GST invoices, receipt PDFs, collection tracking.' },
            { key: 'messaging', name: 'WhatsApp & SMS Notifications', description: 'Automated appointment reminders, lab alerts, broadcast msgs.' },
            { key: 'appointments', name: 'Online Booking Engine', description: 'Patient appointment portal, queue tracking, slot booking.' },
            { key: 'lab-connect', name: 'Lab Integration & Diagnostic Routing', description: 'Connect with independent labs, order diagnostic tests.' },
            { key: 'analytics', name: 'Advanced Clinic Analytics', description: 'Revenue graphs, patient retention analytics, footfall metrics.' },
            { key: 'health-locker', name: 'Patient Health Record Locker', description: 'Digital vault for prescription storage & medical history.' },
        ];

        const activePlans = await SubscriptionPlan.find({ isActive: true });
        const catalog = SERVICES.map(svc => {
            const plans = activePlans.filter(p => p.serviceType === svc.key || (p.serviceType === 'bundle' && p.includedServices.includes(svc.key)));
            return {
                ...svc,
                plans
            };
        });

        res.status(200).json({ success: true, data: catalog });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// PATCH /api/superadmin/facility/:id/services
exports.toggleFacilityServices = async (req, res) => {
    try {
        const { id } = req.params;
        const { type, service, active, durationDays } = req.body;

        const Model = type === 'lab' ? IndependentLab : Clinic;
        const facility = await Model.findById(id);
        if (!facility) return res.status(404).json({ success: false, message: 'Facility not found' });

        if (!facility.activeServices) facility.activeServices = [];

        const existingIdx = facility.activeServices.findIndex(s => s.service === service);
        const expiresAt = active ? new Date(Date.now() + (durationDays || 30) * 24 * 60 * 60 * 1000) : new Date(0);

        if (existingIdx >= 0) {
            if (active) {
                facility.activeServices[existingIdx].expiresAt = expiresAt;
                facility.activeServices[existingIdx].activatedAt = new Date();
            } else {
                facility.activeServices.splice(existingIdx, 1);
            }
        } else if (active) {
            facility.activeServices.push({
                service,
                activatedAt: new Date(),
                expiresAt
            });
        }

        await facility.save();
        res.status(200).json({ success: true, message: `Service '${service}' ${active ? 'activated' : 'deactivated'} successfully!`, activeServices: facility.activeServices });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};


// PATCH /api/superadmin/facility/:id/custom-limits (Admin only)
exports.setCustomLimits = async (req, res) => {
    try {
        const { id } = req.params;
        const { type, customTrafficLimits } = req.body; // type: 'clinic'|'lab'

        if (type === 'clinic') {
            const clinic = await Clinic.findByIdAndUpdate(id, { customTrafficLimits }, { returnDocument: 'after' });
            if (!clinic) return res.status(404).json({ success: false, message: 'Clinic not found' });
        } else {
            const lab = await IndependentLab.findByIdAndUpdate(id, { customTrafficLimits }, { returnDocument: 'after' });
            if (!lab) return res.status(404).json({ success: false, message: 'Lab not found' });
        }
        res.status(200).json({ success: true, message: 'Custom traffic limits saved successfully!' });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// PATCH /api/superadmin/facility/:id/subscription
exports.updateFacilitySubscription = async (req, res) => {
    try {
        const { id } = req.params;
        const { type, subscriptionPlan, subscriptionExpiresAt } = req.body;

        if (type === 'clinic') {
            const clinic = await Clinic.findById(id);
            if (!clinic) return res.status(404).json({ success: false, message: 'Clinic not found' });
            
            if (subscriptionPlan !== undefined) clinic.subscriptionPlan = subscriptionPlan;
            if (subscriptionExpiresAt !== undefined) {
                clinic.subscriptionExpiresAt = subscriptionExpiresAt ? new Date(subscriptionExpiresAt) : null;
                clinic.isPremium = subscriptionExpiresAt ? new Date(subscriptionExpiresAt) > new Date() : false;
            }
            await clinic.save();
            return res.status(200).json({ success: true, message: 'Clinic subscription updated successfully!' });
        } else {
            const lab = await IndependentLab.findById(id);
            if (!lab) return res.status(404).json({ success: false, message: 'Lab not found' });
            
            if (subscriptionPlan !== undefined) lab.subscriptionPlan = subscriptionPlan;
            if (subscriptionExpiresAt !== undefined) {
                lab.subscriptionExpiresAt = subscriptionExpiresAt ? new Date(subscriptionExpiresAt) : null;
                lab.isPremium = subscriptionExpiresAt ? new Date(subscriptionExpiresAt) > new Date() : false;
            }
            await lab.save();
            return res.status(200).json({ success: true, message: 'Lab subscription updated successfully!' });
        }
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// GET /api/superadmin/facility/:id/overview?type=clinic|lab
exports.getFacilityOverview = async (req, res) => {
    try {
        const { id } = req.params;
        const { type } = req.query; // 'clinic' or 'lab'

        const Queue = require('../models/Queue');

        let facilityDoc = null;
        let members = [];
        let patients = [];
        let supportTickets = [];
        let payments = [];
        let analytics = {
            daily: { labels: [], patients: [], revenue: [], consultations: [] },
            weekly: { labels: [], patients: [], revenue: [], consultations: [] },
            monthly: { labels: [], patients: [], revenue: [], consultations: [] },
            yearly: { labels: [], patients: [], revenue: [], consultations: [] }
        };

        if (type === 'clinic') {
            facilityDoc = await Clinic.findById(id);
            if (!facilityDoc) return res.status(404).json({ success: false, message: 'Clinic not found' });

            // Members (Doctors, Receptionists, Staff)
            members = await User.find({ clinicId: id }).select('-password').sort({ createdAt: -1 });

            const adminUser = members.find(m => m.role === 'admin');
            const facilityObj = facilityDoc.toObject();
            facilityObj.email = adminUser ? adminUser.email : '';
            facilityDoc = facilityObj;

            // Patients
            patients = await Patient.find({ visitedClinics: id }).sort({ updatedAt: -1 }).limit(100);

            // Payments & Financials
            payments = await SubscriptionPayment.find({ facilityId: id }).sort({ createdAt: -1 });

            // Support Tickets
            supportTickets = await SupportTicket.find({
                $or: [
                    { facilityName: facilityDoc.name },
                    { senderEmail: { $in: members.map(m => m.email) } }
                ]
            }).sort({ createdAt: -1 });

            // Fetch queues for analytics
            const queues = await Queue.find({ clinicId: id }).sort({ createdAt: 1 });

            // Aggregate Chart Metrics (Daily, Weekly, Monthly, Yearly)
            const now = new Date();

            // Daily (Last 24 Hours - 6 4-hour slots)
            const dailyLabels = ['12 AM', '4 AM', '8 AM', '12 PM', '4 PM', '8 PM'];
            const dailyPatients = [0, 0, 0, 0, 0, 0];
            const dailyConsults = [0, 0, 0, 0, 0, 0];
            const dailyRevenue = [0, 0, 0, 0, 0, 0];

            // Weekly (Last 7 days)
            const weeklyLabels = [];
            const weeklyPatients = [];
            const weeklyConsults = [];
            const weeklyRevenue = [];
            for (let i = 6; i >= 0; i--) {
                const d = new Date(now);
                d.setDate(d.getDate() - i);
                weeklyLabels.push(d.toLocaleDateString('en-US', { weekday: 'short' }));
                weeklyPatients.push(0);
                weeklyConsults.push(0);
                weeklyRevenue.push(0);
            }

            // Monthly (Last 30 days - 4 weeks)
            const monthlyLabels = ['Week 1', 'Week 2', 'Week 3', 'Week 4'];
            const monthlyPatients = [0, 0, 0, 0];
            const monthlyConsults = [0, 0, 0, 0];
            const monthlyRevenue = [0, 0, 0, 0];

            // Yearly (12 Months)
            const yearlyLabels = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
            const yearlyPatients = new Array(12).fill(0);
            const yearlyConsults = new Array(12).fill(0);
            const yearlyRevenue = new Array(12).fill(0);

            // Populate from Queue records
            queues.forEach(q => {
                const qDate = new Date(q.createdAt);
                const diffDays = Math.floor((now - qDate) / (1000 * 60 * 60 * 24));

                // Weekly bucket
                if (diffDays >= 0 && diffDays < 7) {
                    const idx = 6 - diffDays;
                    if (weeklyPatients[idx] !== undefined) {
                        weeklyPatients[idx]++;
                        if (q.status === 'Completed') weeklyConsults[idx]++;
                        weeklyRevenue[idx] += (facilityDoc.feeConsult || 500);
                    }
                }

                // Monthly bucket
                if (diffDays >= 0 && diffDays < 30) {
                    const weekIdx = Math.min(3, Math.floor(diffDays / 7));
                    monthlyPatients[3 - weekIdx]++;
                    if (q.status === 'Completed') monthlyConsults[3 - weekIdx]++;
                    monthlyRevenue[3 - weekIdx] += (facilityDoc.feeConsult || 500);
                }

                // Yearly bucket
                if (qDate.getFullYear() === now.getFullYear()) {
                    const mIdx = qDate.getMonth();
                    yearlyPatients[mIdx]++;
                    if (q.status === 'Completed') yearlyConsults[mIdx]++;
                    yearlyRevenue[mIdx] += (facilityDoc.feeConsult || 500);
                }

                // Daily bucket (Today)
                if (qDate.toDateString() === now.toDateString()) {
                    const hour = qDate.getHours();
                    const hourIdx = Math.floor(hour / 4);
                    if (dailyPatients[hourIdx] !== undefined) {
                        dailyPatients[hourIdx]++;
                        if (q.status === 'Completed') dailyConsults[hourIdx]++;
                        dailyRevenue[hourIdx] += (facilityDoc.feeConsult || 500);
                    }
                }
            });

            analytics = {
                daily: { labels: dailyLabels, patients: dailyPatients, revenue: dailyRevenue, consultations: dailyConsults },
                weekly: { labels: weeklyLabels, patients: weeklyPatients, revenue: weeklyRevenue, consultations: weeklyConsults },
                monthly: { labels: monthlyLabels, patients: monthlyPatients, revenue: monthlyRevenue, consultations: monthlyConsults },
                yearly: { labels: yearlyLabels, patients: yearlyPatients, revenue: yearlyRevenue, consultations: yearlyConsults }
            };
        } else {
            facilityDoc = await IndependentLab.findById(id).select('-password');
            if (!facilityDoc) return res.status(404).json({ success: false, message: 'Lab not found' });

            // Members (Lab Admin info as primary member)
            members = [{
                _id: facilityDoc._id,
                name: facilityDoc.labName,
                email: facilityDoc.email,
                phone: facilityDoc.phone,
                role: 'Lab Director',
                createdAt: facilityDoc.createdAt,
                isActive: facilityDoc.isActive
            }];

            // External Lab Requests
            const requests = await ExternalLabRequest.find({ labId: id }).sort({ createdAt: -1 });

            // Unique patients from test requests
            const patientMap = new Map();
            requests.forEach(r => {
                if (!patientMap.has(r.patientPhone)) {
                    patientMap.set(r.patientPhone, {
                        _id: r._id,
                        name: r.patientName,
                        phone: r.patientPhone,
                        lastVisit: r.requestedAt,
                        totalVisits: 1,
                        status: r.status
                    });
                } else {
                    const existing = patientMap.get(r.patientPhone);
                    existing.totalVisits += 1;
                    if (new Date(r.requestedAt) > new Date(existing.lastVisit)) {
                        existing.lastVisit = r.requestedAt;
                    }
                }
            });
            patients = Array.from(patientMap.values());

            // Financials
            payments = await SubscriptionPayment.find({ facilityId: id }).sort({ createdAt: -1 });

            // Support Tickets
            supportTickets = await SupportTicket.find({
                $or: [
                    { facilityName: facilityDoc.labName },
                    { senderEmail: facilityDoc.email }
                ]
            }).sort({ createdAt: -1 });

            // Analytics for Lab (Test Requests Volume & Revenue)
            const now = new Date();
            const weeklyLabels = [];
            const weeklyRequests = [];
            const weeklyCompleted = [];
            const weeklyRevenue = [];

            for (let i = 6; i >= 0; i--) {
                const d = new Date(now);
                d.setDate(d.getDate() - i);
                weeklyLabels.push(d.toLocaleDateString('en-US', { weekday: 'short' }));
                weeklyRequests.push(0);
                weeklyCompleted.push(0);
                weeklyRevenue.push(0);
            }

            requests.forEach(r => {
                const rDate = new Date(r.requestedAt);
                const diffDays = Math.floor((now - rDate) / (1000 * 60 * 60 * 24));
                if (diffDays >= 0 && diffDays < 7) {
                    const idx = 6 - diffDays;
                    if (weeklyRequests[idx] !== undefined) {
                        weeklyRequests[idx]++;
                        if (r.status === 'Completed') weeklyCompleted[idx]++;
                        weeklyRevenue[idx] += 450;
                    }
                }
            });

            const yearlyLabels = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
            const yearlyRequests = new Array(12).fill(0);
            const yearlyCompleted = new Array(12).fill(0);
            const yearlyRevenue = new Array(12).fill(0);

            requests.forEach(r => {
                const rDate = new Date(r.requestedAt);
                if (rDate.getFullYear() === now.getFullYear()) {
                    const mIdx = rDate.getMonth();
                    yearlyRequests[mIdx]++;
                    if (r.status === 'Completed') yearlyCompleted[mIdx]++;
                    yearlyRevenue[mIdx] += 450;
                }
            });

            analytics = {
                daily: { labels: ['Morning', 'Afternoon', 'Evening'], patients: [requests.length, 0, 0], revenue: [requests.length * 450, 0, 0], consultations: [requests.length, 0, 0] },
                weekly: { labels: weeklyLabels, patients: weeklyRequests, revenue: weeklyRevenue, consultations: weeklyCompleted },
                monthly: { labels: ['Week 1', 'Week 2', 'Week 3', 'Week 4'], patients: [requests.length, 0, 0, 0], revenue: [requests.length * 450, 0, 0, 0], consultations: [requests.length, 0, 0, 0] },
                yearly: { labels: yearlyLabels, patients: yearlyRequests, revenue: yearlyRevenue, consultations: yearlyCompleted }
            };
        }

        res.status(200).json({
            success: true,
            type,
            facility: facilityDoc,
            members,
            patients,
            financials: {
                payments,
                totalRevenue: payments.filter(p => p.status === 'captured').reduce((acc, p) => acc + p.amount, 0)
            },
            supportTickets,
            analytics
        });
    } catch (error) {
        console.error('Error fetching facility overview:', error.message);
        res.status(500).json({ success: false, message: error.message });
    }
};

// PATCH /api/superadmin/facility/:id/approval
exports.approveOrRejectFacility = async (req, res) => {
    try {
        const { id } = req.params;
        const { type, status, reason } = req.body; // type: 'clinic'|'lab', status: 'approved'|'rejected'

        if (!['approved', 'rejected'].includes(status)) {
            return res.status(400).json({ success: false, message: "Status must be 'approved' or 'rejected'" });
        }

        let facilityName = '';
        let contactEmail = '';
        let facilityCode = '';

        if (type === 'clinic') {
            const clinic = await Clinic.findById(id);
            if (!clinic) return res.status(404).json({ success: false, message: 'Clinic not found' });

            clinic.approvalStatus = status;
            clinic.isActive = (status === 'approved');
            await clinic.save();

            facilityName = clinic.name;
            facilityCode = clinic.clinicCode;

            // Find primary admin email
            const admin = await User.findOne({ clinicId: clinic._id, role: 'admin' });
            if (admin) contactEmail = admin.email;
        } else {
            const lab = await IndependentLab.findById(id);
            if (!lab) return res.status(404).json({ success: false, message: 'Lab not found' });

            lab.approvalStatus = status;
            lab.isActive = (status === 'approved');
            await lab.save();

            facilityName = lab.labName;
            facilityCode = lab.labCode;
            contactEmail = lab.email;
        }

        // Send decision notification email
        const { sendApprovalDecisionEmail } = require('../utils/send_email');
        if (contactEmail) {
            sendApprovalDecisionEmail({
                facilityName,
                facilityType: type,
                facilityCode,
                contactEmail,
                status,
                reason
            }).catch(err => console.error('Failed to send approval decision email:', err.message));
        }

        res.status(200).json({
            success: true,
            approvalStatus: status,
            message: `Facility ${facilityName} has been ${status.toUpperCase()}.`
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// POST /api/superadmin/facility/:id/send-email
exports.sendFacilityEmail = async (req, res) => {
    try {
        const { id } = req.params;
        const { type, email, subject, body } = req.body;

        if (!subject || !body) {
            return res.status(400).json({ success: false, message: 'Subject and body are required.' });
        }

        let recipientEmail = email;

        // If email isn't provided, fetch it
        if (!recipientEmail) {
            if (type === 'clinic') {
                const admin = await User.findOne({ clinicId: id, role: 'admin' });
                if (admin) recipientEmail = admin.email;
            } else {
                const lab = await IndependentLab.findById(id);
                if (lab) recipientEmail = lab.email;
            }
        }

        if (!recipientEmail) {
            return res.status(400).json({ success: false, message: 'Recipient email not found for this facility.' });
        }

        const { sendEmail } = require('../utils/send_email');
        await sendEmail(recipientEmail, subject, body);

        res.status(200).json({ success: true, message: `Email sent successfully to ${recipientEmail}` });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};


