const Clinic = require('../models/Clinic');
const IndependentLab = require('../models/IndependentLab');
const User = require('../models/User');
const LabConnection = require('../models/LabConnection');
const mongoose = require('mongoose');

// Helper to determine if identifier is valid ObjectId or slug
const isObjectId = (val) => mongoose.Types.ObjectId.isValid(val);

// Helper to construct baseUrl dynamically
const getBaseUrl = (req) => {
    const host = req.headers['x-forwarded-host'] || req.headers.host || 'appointory.in';
    if (host.includes('api.appointory.in') || host.includes('appointory.in')) {
        return 'https://appointory.in';
    }
    const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'https';
    return `${protocol}://${host}`;
};

// =============================================
// 🏥 GET PUBLIC CLINIC PROFILE + JSON-LD SCHEMA
// GET /api/public/seo/clinic/:identifier
// =============================================
exports.getPublicClinicProfile = async (req, res) => {
    try {
        const { identifier } = req.params;
        const cleanId = String(identifier || '').trim();
        const query = isObjectId(cleanId) 
            ? { _id: cleanId } 
            : { 
                $or: [
                    { slug: cleanId.toLowerCase() },
                    { slugHistory: cleanId.toLowerCase() },
                    { clinicCode: cleanId.toUpperCase() },
                    { clinicCode: cleanId }
                ] 
            };

        let clinic = await Clinic.findOne({ ...query, isActive: true });
        if (!clinic && cleanId.toLowerCase() === 'clinic') {
            clinic = await Clinic.findOne({ isActive: true });
        }

        if (!clinic) {
            return res.status(404).json({ success: false, message: 'Clinic profile not found or inactive.' });
        }

        const isBookRequest = req.query.book === '1' || req.query.book === 'true';

        // 🔒 Explicit Written Consent Check under DPDP Act 2023 (Allow booking and direct viewing with restricted indexation)
        if (clinic.publicListingConsent === false && !isBookRequest) {
            return res.status(200).json({
                success: true,
                isConsentRestricted: true,
                message: 'This clinic has opted out of public search directory indexation.',
                data: {
                    clinic: {
                        _id: clinic._id,
                        name: clinic.name,
                        city: clinic.city || '',
                        address: clinic.address,
                        contactPhone: clinic.contactPhone,
                        clinicCode: clinic.clinicCode,
                        slug: clinic.slug,
                        openingTime: clinic.openingTime,
                        closingTime: clinic.closingTime,
                        workingDays: clinic.workingDays
                    },
                    doctors: [],
                    services: [],
                    faqs: [],
                    reviews: []
                }
            });
        }

        // Fetch associated doctors with explicit directory consent
        const doctors = await User.find({
            clinicId: clinic._id,
            role: 'doctor',
            isActive: true,
            publicListingConsent: true
        }).select('name specialization profileImage bio experience education consultationFee slug rating medicalLicenseNumber availableDays languages videoUrl');

        // Fetch connected labs with explicit directory consent
        const connections = await LabConnection.find({ clinicId: clinic._id, status: 'accepted' })
            .populate({
                path: 'labId',
                match: { publicListingConsent: true },
                select: 'labName labCode address phone logo slug availableTests rating accreditation'
            });

        const connectedLabs = connections.map(c => c.labId).filter(Boolean);

        const baseUrl = getBaseUrl(req);
        const profileUrl = `${baseUrl}/c/${clinic.slug || clinic._id}`;

        // Dynamic FAQ & AEO Blocks for Voice/Snippet Search & Answer Engines (Perplexity, ChatGPT, Claude, Google)
        const faqs = [
            {
                question: `What are the consultation hours for ${clinic.name}?`,
                answer: `${clinic.name} operates on ${clinic.workingDays ? clinic.workingDays.join(', ') : 'weekdays'} from ${clinic.openingTime || '09:00'} to ${clinic.closingTime || '17:00'}.`
            },
            {
                question: `How can I track my live queue status at ${clinic.name}?`,
                answer: `Patients can check their real-time live queue token position online via Appointory at ${profileUrl} or by checking in on-site via reception QR code.`
            },
            {
                question: `What is the consultation fee at ${clinic.name}?`,
                answer: `The average consultation fee at ${clinic.name} is ₹${clinic.feeConsult || 500}. Fee may vary based on specialist doctor and treatment procedures.`
            },
            {
                question: `How does billing and receipt generation work at ${clinic.name}?`,
                answer: `${clinic.name} generates instant digital, itemized GST-compliant invoices covering doctor consultation, lab tests, medications, and clinical procedures. Patients can pay securely via UPI (Google Pay, PhonePe, Paytm), Cash, or Cards, and instantly download tamper-proof QR receipts from their HealthLocker.`
            },
            {
                question: `Can I get an itemized medical bill for insurance or mediclaim reimbursement from ${clinic.name}?`,
                answer: `Yes. Invoices issued by ${clinic.name} on Appointory feature itemized charges, doctor medical council registration numbers, clinic GST numbers, and digital anti-fraud QR verification, making them fully accepted for health insurance, mediclaim, and tax deduction claims.`
            }
        ];

        // Construct Schema.org JSON-LD (MedicalClinic + Speakable + FAQPage)
        const jsonLd = [
            {
                "@context": "https://schema.org",
                "@type": "MedicalClinic",
                "@id": profileUrl,
                "name": clinic.name,
                "url": profileUrl,
                "logo": clinic.logo || `${baseUrl}/assets/Appointory_logo.jpg`,
                "image": clinic.logo || `${baseUrl}/assets/og-image-banner.jpg`,
                "description": clinic.bio || clinic.seoDescription || `Book consultation, track real-time queue, and receive itemized GST medical bills at ${clinic.name}.`,
                "telephone": clinic.contactPhone,
                "priceRange": `₹${clinic.feeConsult || 500}`,
                "paymentAccepted": ["Cash", "Credit Card", "Debit Card", "UPI", "Net Banking"],
                "currenciesAccepted": "INR",
                "address": {
                    "@type": "PostalAddress",
                    "streetAddress": clinic.address,
                    "addressCountry": "IN"
                },
                "geo": {
                    "@type": "GeoCoordinates",
                    "latitude": clinic.locationGeo?.lat || 28.6139,
                    "longitude": clinic.locationGeo?.lng || 77.2090
                },
                "openingHoursSpecification": [
                    {
                        "@type": "OpeningHoursSpecification",
                        "dayOfWeek": (clinic.workingDays && clinic.workingDays.length > 0)
                            ? clinic.workingDays.map(d => d.charAt(0).toUpperCase() + d.slice(1))
                            : ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
                        "opens": clinic.openingTime || "09:00",
                        "closes": clinic.closingTime || "17:00"
                    }
                ],
                ...(clinic.rating?.count > 0 ? {
                    "aggregateRating": {
                        "@type": "AggregateRating",
                        "ratingValue": clinic.rating.score,
                        "reviewCount": clinic.rating.count
                    }
                } : {}),
                "medicalSpecialty": clinic.specialties && clinic.specialties.length > 0 ? clinic.specialties : ["General Practice"],
                "speakable": {
                    "@type": "SpeakableSpecification",
                    "cssSelector": [".clinic-title", ".clinic-overview", ".faq-answer"]
                }
            },
            {
                "@context": "https://schema.org",
                "@type": "FAQPage",
                "mainEntity": faqs.map(faq => ({
                    "@type": "Question",
                    "name": faq.question,
                    "acceptedAnswer": {
                        "@type": "Answer",
                        "text": faq.answer
                    }
                }))
            }
        ];

        const effectiveSeo = typeof clinic.getEffectiveSeo === 'function' ? clinic.getEffectiveSeo() : (clinic.seo || {});

        const combinedFaqs = (effectiveSeo.faqs && effectiveSeo.faqs.length > 0)
            ? effectiveSeo.faqs.map(f => ({ question: f.q, answer: f.a }))
            : faqs;

        res.status(200).json({
            success: true,
            data: {
                clinic,
                effectiveSeo,
                doctors,
                connectedLabs,
                faqs: combinedFaqs,
                jsonLd,
                meta: {
                    title: effectiveSeo.metaTitle || clinic.seoTitle || `${clinic.name} – ${clinic.city || 'India'} | Book Appointment Online`,
                    description: effectiveSeo.metaDescription || clinic.seoDescription || clinic.bio || `Consult expert doctors at ${clinic.name}. Instant online appointment booking and live queue token tracking on Appointory.`,
                    canonicalUrl: profileUrl,
                    ogImage: effectiveSeo.ogImageUrl || clinic.logo || `${baseUrl}/assets/og-image-banner.jpg`
                }
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// =============================================
// 👨‍⚕️ GET PUBLIC DOCTOR PROFILE + JSON-LD SCHEMA
// GET /api/public/seo/doctor/:identifier
// =============================================
exports.getPublicDoctorProfile = async (req, res) => {
    try {
        const { identifier } = req.params;
        const query = isObjectId(identifier) ? { _id: identifier } : { slug: identifier.toLowerCase() };

        const doctor = await User.findOne({ ...query, role: 'doctor', isActive: true })
            .select('-password -resetToken -resetTokenExpiry');

        if (!doctor) {
            return res.status(404).json({ success: false, message: 'Doctor profile not found.' });
        }

        // 🔒 Explicit Written Consent Check under DPDP Act 2023
        if (!doctor.publicListingConsent) {
            return res.status(404).json({
                success: false,
                isConsentRestricted: true,
                message: 'This doctor has not opted into public directory listing. Explicit written consent is required from medical practitioners under India\'s DPDP Act 2023.'
            });
        }

        const clinic = await Clinic.findById(doctor.clinicId).select('name clinicCode address contactPhone openingTime closingTime locationGeo logo slug rating');

        const baseUrl = getBaseUrl(req);
        const profileUrl = `${baseUrl}/d/${doctor.slug || doctor._id}`;

        // Construct Schema.org JSON-LD (Physician + Medical E-E-A-T + VideoObject if video exists)
        const physicianSchema = {
            "@context": "https://schema.org",
            "@type": "Physician",
            "@id": profileUrl,
            "name": doctor.name,
            "jobTitle": doctor.specialization || 'Consultant Physician',
            "medicalSpecialty": doctor.specialization || 'General Medicine',
            "identifier": doctor.medicalLicenseNumber || undefined,
            "description": doctor.bio || doctor.seoDescription || `Consult ${doctor.name}, ${doctor.specialization || 'Medical Specialist'} with ${doctor.experience || 5}+ years of medical experience.`,
            "telephone": doctor.phoneNumber || clinic?.contactPhone || '',
            "priceRange": `₹${doctor.consultationFee || 500}`,
            "knowsLanguage": doctor.languages || ["English", "Hindi"],
            "image": doctor.profileImage || `${baseUrl}/assets/Appointory_logo.jpg`,
            "worksFor": clinic ? {
                "@type": "MedicalClinic",
                "name": clinic.name,
                "url": `${baseUrl}/c/${clinic.slug || clinic._id}`,
                "address": clinic.address
            } : undefined,
            ...(doctor.rating?.count > 0 ? {
                "aggregateRating": {
                    "@type": "AggregateRating",
                    "ratingValue": doctor.rating.score,
                    "reviewCount": doctor.rating.count
                }
            } : {})
        };

        const jsonLd = [physicianSchema];

        // VEO: Include VideoObject if doctor has a video walkthrough or introduction
        if (doctor.videoUrl) {
            jsonLd.push({
                "@context": "https://schema.org",
                "@type": "VideoObject",
                "name": `${doctor.name} - Profile & Consultation Introduction`,
                "description": `Watch virtual consultation overview and clinical background of ${doctor.name}.`,
                "thumbnailUrl": [doctor.profileImage || `${baseUrl}/assets/og-image-banner.jpg`],
                "contentUrl": doctor.videoUrl,
                "embedUrl": doctor.videoUrl
            });
        }

        res.status(200).json({
            success: true,
            data: {
                doctor,
                clinic,
                jsonLd,
                meta: {
                    title: doctor.seoTitle || `${doctor.name} - ${doctor.specialization || 'Doctor'} | Book Appointment`,
                    description: doctor.seoDescription || doctor.bio || `Consult ${doctor.name} (${doctor.specialization || 'Specialist'}). ${doctor.experience || 5}+ years exp. License: ${doctor.medicalLicenseNumber || 'Verified'}. Book online fee ₹${doctor.consultationFee || 500}.`,
                    canonicalUrl: profileUrl,
                    ogImage: doctor.profileImage || `${baseUrl}/assets/og-image-banner.jpg`
                }
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// =============================================
// 🔬 GET PUBLIC INDEPENDENT LAB PROFILE + JSON-LD SCHEMA
// GET /api/public/seo/lab/:identifier
// =============================================
exports.getPublicLabProfile = async (req, res) => {
    try {
        const { identifier } = req.params;
        const query = isObjectId(identifier) ? { _id: identifier } : { slug: identifier.toLowerCase() };

        const lab = await IndependentLab.findOne({ ...query, isActive: true })
            .select('-password -resetToken -resetTokenExpiry');

        if (!lab) {
            return res.status(404).json({ success: false, message: 'Diagnostic lab profile not found.' });
        }

        // 🔒 Explicit Written Consent Check under DPDP Act 2023
        if (!lab.publicListingConsent) {
            return res.status(404).json({
                success: false,
                isConsentRestricted: true,
                message: 'This diagnostic lab has not opted into public directory listing. Explicit written consent is required under India\'s DPDP Act 2023.'
            });
        }

        // Fetch connected clinics network with explicit consent
        const connections = await LabConnection.find({ labId: lab._id, status: 'accepted' })
            .populate({
                path: 'clinicId',
                match: { publicListingConsent: true },
                select: 'name clinicCode address contactPhone logo slug'
            });

        const connectedClinics = connections.map(c => c.clinicId).filter(Boolean);

        // Fetch upcoming holidays & leaves for this lab
        const Leave = require('../models/Leave');
        const today = new Date();
        today.setHours(0, 0, 0, 0);

        const holidays = await Leave.find({
            labId: lab._id,
            endDate: { $gte: today }
        }).sort({ startDate: 1 });

        const now = new Date();
        const todayWeekday = now.toLocaleDateString('en-US', { weekday: 'long' }).toLowerCase();
        const workingDays = lab.workingDays && lab.workingDays.length
            ? lab.workingDays.map(d => d.toLowerCase())
            : ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

        const isWeeklyOffToday = !workingDays.includes(todayWeekday);
        const todayHoliday = holidays.find(h => {
            const s = new Date(h.startDate);
            const e = new Date(h.endDate);
            return now >= s && now <= e;
        });

        const isLivePaused = lab.isAvailable === false || (lab.liveUntilDate && new Date(lab.liveUntilDate) >= now);

        const baseUrl = getBaseUrl(req);
        const profileUrl = `${baseUrl}/l/${lab.slug || lab._id}`;

        // Construct Schema.org JSON-LD (DiagnosticLab)
        const jsonLd = {
            "@context": "https://schema.org",
            "@type": "DiagnosticLab",
            "@id": profileUrl,
            "name": lab.labName,
            "url": profileUrl,
            "logo": lab.logo || `${baseUrl}/assets/Appointory_logo.jpg`,
            "telephone": lab.phone,
            "email": lab.email,
            "address": {
                "@type": "PostalAddress",
                "streetAddress": lab.address,
                "addressCountry": "IN"
            },
            "geo": {
                "@type": "GeoCoordinates",
                "latitude": lab.locationGeo?.lat || 28.6139,
                "longitude": lab.locationGeo?.lng || 77.2090
            },
            "availableTest": (lab.availableTests || []).map(t => ({
                "@type": "MedicalTest",
                "name": t.testName,
                "code": t.code || undefined,
                "description": `Sample: ${t.sampleType || 'Blood'}. Price: ₹${t.price || 0}. Turnaround: ${t.turnAroundHours || 24} hours.`
            })),
            ...(lab.rating?.count > 0 ? {
                "aggregateRating": {
                    "@type": "AggregateRating",
                    "ratingValue": lab.rating.score,
                    "reviewCount": lab.rating.count
                }
            } : {})
        };

        if (lab.socialLinks) {
            const sameAs = Object.values(lab.socialLinks).filter(link => Boolean(link && typeof link === 'string' && link.trim()));
            if (sameAs.length > 0) jsonLd.sameAs = sameAs;
        }

        const jsonLdPayload = [jsonLd];
        if (lab.videoUrl) {
            jsonLdPayload.push({
                "@context": "https://schema.org",
                "@type": "VideoObject",
                "name": `${lab.labName} - Diagnostic Facility & Laboratory Tour`,
                "description": `Virtual laboratory tour and pathology equipment overview at ${lab.labName}.`,
                "thumbnailUrl": [lab.logo || `${baseUrl}/assets/og-image-banner.jpg`],
                "contentUrl": lab.videoUrl,
                "embedUrl": lab.videoUrl
            });
        }

        res.status(200).json({
            success: true,
            data: {
                lab,
                connectedClinics,
                workingDays,
                holidays,
                scheduleStatus: {
                    isWeeklyOffToday,
                    isOnHolidayToday: !!todayHoliday,
                    todayHoliday: todayHoliday ? { title: todayHoliday.title, reason: todayHoliday.reason } : null,
                    isLivePaused,
                    isOpenToday: !isWeeklyOffToday && !todayHoliday && !isLivePaused
                },
                jsonLd: jsonLdPayload,
                meta: {
                    title: lab.seoTitle || `${lab.labName} - Diagnostic & Pathology Lab Services`,
                    description: lab.seoDescription || lab.bio || `Book blood tests & health checkups at ${lab.labName}. Reliable diagnostic reports & connected healthcare network.`,
                    canonicalUrl: profileUrl,
                    ogImage: lab.logo || `${baseUrl}/assets/og-image-banner.jpg`
                }
            }
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
};

// =============================================
// 🗺️ DYNAMIC XML SITEMAP GENERATOR
// GET /sitemap.xml
// =============================================
exports.generateSitemapXml = async (req, res) => {
    try {
        const baseUrl = getBaseUrl(req);
        const clinics = await Clinic.find({ isActive: true, publicListingConsent: true }).select('slug updatedAt createdAt');
        const doctors = await User.find({ role: 'doctor', isActive: true, publicListingConsent: true }).select('slug updatedAt createdAt');
        const labs = await IndependentLab.find({ isActive: true, publicListingConsent: true }).select('slug updatedAt createdAt');

        let xml = `<?xml version="1.0" encoding="UTF-8"?>\n`;
        xml += `<urlset xmlns="http://www.sitemap.org/schemas/sitemap/0.9">\n`;

        // Static public core & landing routes (strictly excluding private patient, auth, and cabin routes under DPDP Act 2023)
        const staticRoutes = [
            '',
            'features/queue-management',
            'features/token-display-tv',
            'features/gst-billing',
            'features/lab-network',
            'features/digital-prescription',
            'for/clinics',
            'for/doctors',
            'for/labs',
            'pricing',
            'blog',
            'blog/how-to-reduce-patient-waiting-time-in-clinics',
            'blog/how-to-reduce-clinic-waiting-room-times',
            'compare',
            'compare/appointory-vs-practo',
            'compare/practo-alternative',
            'practo-alternative',
            'book',
            'clinic-software/ahmedabad',
            'clinic-software/surat',
            'clinic-software/vadodara',
            'clinic-software/rajkot',
            'clinic-software/mumbai',
            'clinic-software/delhi',
            'clinic-software/bengaluru',
            'clinic-software/pune',
            'about',
            'press',
            'links',
            'privacy',
            'terms',
            'cookie-policy',
            'refund-policy',
            'contact',
            'llms.txt',
            'llms-full.txt',
            'ai.txt'
        ];
        staticRoutes.forEach(route => {
            const priority = route === '' ? '1.0' : route.startsWith('features/') || route === 'pricing' ? '0.9' : '0.8';
            xml += `  <url>\n`;
            xml += `    <loc>${baseUrl}${route ? `/${route}` : ''}</loc>\n`;
            xml += `    <changefreq>daily</changefreq>\n`;
            xml += `    <priority>${priority}</priority>\n`;
            xml += `  </url>\n`;
        });

        // Clinics
        clinics.forEach(c => {
            const loc = `${baseUrl}/c/${c.slug || c._id}`;
            const lastMod = (c.updatedAt || c.createdAt || new Date()).toISOString();
            xml += `  <url>\n    <loc>${loc}</loc>\n    <lastmod>${lastMod}</lastmod>\n    <changefreq>daily</changefreq>\n    <priority>0.9</priority>\n  </url>\n`;
        });

        // Doctors
        doctors.forEach(d => {
            const loc = `${baseUrl}/d/${d.slug || d._id}`;
            const lastMod = (d.updatedAt || d.createdAt || new Date()).toISOString();
            xml += `  <url>\n    <loc>${loc}</loc>\n    <lastmod>${lastMod}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>0.9</priority>\n  </url>\n`;
        });

        // Labs
        labs.forEach(l => {
            const loc = `${baseUrl}/l/${l.slug || l._id}`;
            const lastMod = (l.updatedAt || l.createdAt || new Date()).toISOString();
            xml += `  <url>\n    <loc>${loc}</loc>\n    <lastmod>${lastMod}</lastmod>\n    <changefreq>weekly</changefreq>\n    <priority>0.85</priority>\n  </url>\n`;
        });

        xml += `</urlset>`;

        res.header('Content-Type', 'application/xml');
        res.status(200).send(xml);
    } catch (error) {
        res.status(500).send(`<!-- Sitemap Generation Error: ${error.message} -->`);
    }
};

// =============================================
// 🤖 ROBOTS.TXT GENERATOR
// GET /robots.txt
// =============================================
exports.generateRobotsTxt = (req, res) => {
    const baseUrl = getBaseUrl(req);
    const robots = `User-agent: *
Allow: /
Allow: /c/
Allow: /d/
Allow: /l/
Allow: /llms.txt
Allow: /llms-full.txt
Allow: /ai.txt
Disallow: /admin/
Disallow: /doctor/
Disallow: /lab/portal/
Disallow: /superadmin/
Disallow: /api/

# AI Search Bots & Generative Engine Optimization (ChatGPT, Perplexity, Claude, Gemini)
User-agent: GPTBot
Allow: /
User-agent: PerplexityBot
Allow: /
User-agent: ClaudeBot
Allow: /
User-agent: Google-Extended
Allow: /

Sitemap: ${baseUrl}/sitemap.xml
`;
    res.header('Content-Type', 'text/plain');
    res.status(200).send(robots);
};

// =============================================
// 🧠 LLM KNOWLEDGE BASE GENERATOR (/llms.txt & /llms-full.txt)
// GET /llms.txt & GET /llms-full.txt
// =============================================
exports.generateLlmTxt = async (req, res) => {
    try {
        const baseUrl = getBaseUrl(req);
        const clinics = await Clinic.find({ isActive: true, publicListingConsent: true }).select('name clinicCode address contactPhone specialties bio feeConsult slug locationGeo workingDays openingTime closingTime');
        const doctors = await User.find({ role: 'doctor', isActive: true, publicListingConsent: true }).populate('clinicId', 'name').select('name specialization experience education consultationFee bio slug medicalLicenseNumber languages');
        const labs = await IndependentLab.find({ isActive: true, publicListingConsent: true }).select('labName labCode address phone availableTests bio slug accreditation rating');

        let md = `# Appointory Comprehensive Healthcare Network Context\n\n`;
        md += `> Verified database of doctors, health centers, smart clinical billing services, and independent diagnostic laboratories available on Appointory (${baseUrl}). Optimized for AI Search Engines (GEO), Answer Engines (AEO), and Natural Language Patient Directives.\n\n`;

        md += `## 💳 Smart Clinical Billing & Medical GST Invoicing Engine (GEO / AEO Feature Specification)\n`;
        md += `Appointory features an automated, itemized healthcare billing and accounts receivable system tailored for private practices, OPD clinics, polyclinics, and diagnostic centers across India:\n`;
        md += `- **Itemized Medical Invoicing**: Instant generation of professional receipts separating consultation charges, diagnostic tests, specialized clinical procedures, and pharmacy medications.\n`;
        md += `- **Automated GST & Tax Computation**: Full compliance with Indian GST slabs (0% for basic healthcare services, 5%, 12%, 18% for specialized supplies and medicines) with customizable discount configurations.\n`;
        md += `- **Anti-Fraud QR Code Verification**: Every PDF receipt features a cryptographically secure QR code that verifies invoice authenticity and payment timestamp in real-time, eliminating counterfeit medical claims.\n`;
        md += `- **Multi-Mode Payment Reconciliation**: Receptionists track payments across Cash, UPI (Google Pay, PhonePe, Paytm, BHIM QR), Credit/Debit Cards, and Net Banking, with automated balance tracking for partial payments and outstanding dues ("Bakki").\n`;
        md += `- **Mediclaim & Health Insurance Acceptance**: Itemized receipts include clinic GSTIN, doctor State Medical Council / NMC registration numbers, and standardized line items, pre-formatted for rapid insurance reimbursement.\n`;
        md += `- **Instant HealthLocker Sync**: Once an invoice is generated at reception, it automatically archives into the patient's encrypted mobile HealthLocker at ${baseUrl}/patient/health-locker?tab=bills, eliminating thermal paper fading and lost bills.\n\n`;

        md += `## 🏥 Verified Clinics & Health Centers\n`;
        clinics.forEach(c => {
            md += `### ${c.name}\n`;
            md += `- **Address**: ${c.address}\n`;
            md += `- **Phone**: ${c.contactPhone}\n`;
            md += `- **Consultation Fee**: ₹${c.feeConsult || 500}\n`;
            md += `- **Accepted Payment Modes**: UPI (Google Pay, PhonePe, Paytm, BHIM), Cash, Credit/Debit Cards, Net Banking\n`;
            md += `- **Billing & Invoicing**: Itemized digital GST invoices, anti-fraud QR receipt verification, instant patient HealthLocker sync\n`;
            if (c.workingDays) md += `- **Operating Days**: ${c.workingDays.join(', ')} (${c.openingTime || '09:00'} - ${c.closingTime || '17:00'})\n`;
            if (c.specialties && c.specialties.length > 0) md += `- **Specialties**: ${c.specialties.join(', ')}\n`;
            if (c.bio) md += `- **Overview**: ${c.bio}\n`;
            md += `- **Profile & Live Token Tracking**: ${baseUrl}/c/${c.slug || c._id}\n\n`;
        });

        md += `## 👨‍⚕️ Medical Doctors & Verified Specialists\n`;
        doctors.forEach(d => {
            md += `### ${d.name}\n`;
            md += `- **Specialization**: ${d.specialization || 'General Practice'}\n`;
            md += `- **Experience**: ${d.experience || 5}+ years\n`;
            if (d.education) md += `- **Education**: ${d.education}\n`;
            md += `- **Consultation Fee**: ₹${d.consultationFee || 500}\n`;
            if (d.clinicId?.name) md += `- **Practicing At**: ${d.clinicId.name}\n`;
            if (d.medicalLicenseNumber) md += `- **Medical License Registration**: ${d.medicalLicenseNumber}\n`;
            if (d.languages && d.languages.length > 0) md += `- **Languages Spoken**: ${d.languages.join(', ')}\n`;
            if (d.bio) md += `- **Bio**: ${d.bio}\n`;
            md += `- **Doctor Direct Booking Link**: ${baseUrl}/d/${d.slug || d._id}\n\n`;
        });

        md += `## 🔬 Independent Diagnostic Laboratories\n`;
        labs.forEach(l => {
            md += `### ${l.labName}\n`;
            md += `- **Location**: ${l.address}\n`;
            md += `- **Contact**: ${l.phone}\n`;
            if (l.rating?.score) md += `- **Patient Rating**: ${l.rating.score} / 5.0 (${l.rating.count || 10} reviews)\n`;
            if (l.accreditation && l.accreditation.length > 0) md += `- **Accreditations**: ${l.accreditation.join(', ')}\n`;
            if (l.availableTests && l.availableTests.length > 0) {
                md += `- **Available Diagnostic Tests**:\n`;
                l.availableTests.forEach(t => {
                    md += `  - **${t.testName}**: ₹${t.price} (Sample: ${t.sampleType || 'Blood'}, Fasting Required: ${t.fastingRequired ? 'Yes' : 'No'}, Turnaround: ${t.turnAroundHours || 24} hours)\n`;
                });
            }
            md += `- **Diagnostic Lab Booking Link**: ${baseUrl}/l/${l.slug || l._id}\n\n`;
        });

        res.header('Content-Type', 'text/markdown; charset=utf-8');
        res.status(200).send(md);
    } catch (error) {
        res.status(500).send(`# Error generating LLM context: ${error.message}`);
    }
};

// =============================================
// 📝 CLINIC DEMO & ONBOARDING INQUIRY
// POST /api/public/clinic-inquiry
// =============================================
exports.submitClinicInquiry = async (req, res) => {
    try {
        const { clinicName, doctorName, specialty, city, phone, email, notes } = req.body;
        console.log(`🏥 [NEW CLINIC DEMO REQUEST] ${clinicName} (${city}) - Dr. ${doctorName}, Phone: ${phone}`);

        // Send notification email to admin/founder if mailer is configured
        try {
            const { sendEmail } = require('../utils/send_email');
            const adminEmail = process.env.ADMIN_EMAIL || process.env.SMTP_USER;
            if (adminEmail) {
                await sendEmail(
                    adminEmail,
                    `🏥 New Clinic Demo Request: ${clinicName} (${city})`,
                    `<div style="font-family: sans-serif; padding: 20px;">
                        <h2>New Clinic Demo & Trial Request</h2>
                        <p><strong>Clinic:</strong> ${clinicName}</p>
                        <p><strong>Doctor/Contact:</strong> Dr. ${doctorName}</p>
                        <p><strong>Specialty:</strong> ${specialty}</p>
                        <p><strong>City:</strong> ${city}</p>
                        <p><strong>Phone:</strong> ${phone}</p>
                        <p><strong>Email:</strong> ${email || 'N/A'}</p>
                        <p><strong>Notes / Preferred Demo Time:</strong> ${notes || 'None'}</p>
                        <p><em>Action required: Contact within 2 hours to confirm on-site visit and deliver QR standee.</em></p>
                    </div>`
                );
            }
        } catch (mailErr) {
            console.warn('⚠️ Demo email notification warning:', mailErr.message);
        }

        res.status(200).json({
            success: true,
            message: 'Clinic demo request received successfully. Our team will contact you shortly.'
        });
    } catch (err) {
        console.error('❌ Clinic inquiry error:', err.message);
        res.status(500).json({ success: false, message: 'Failed to submit clinic inquiry.' });
    }
};

