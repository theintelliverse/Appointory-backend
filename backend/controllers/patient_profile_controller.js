const Patient = require('../models/Patient');
const MedicalRecord = require('../models/MedicalRecord');
const PatientInvoice = require('../models/PatientInvoice');
/**
 * @desc    Get current patient profile & medical history
 * @route   GET /api/patient/me
 * @access  Private (Patient)
 */
exports.getPatientProfile = async (req, res) => {
    try {
        console.log("👤 Token Payload:", req.user);

        if (!req.user || (!req.user.phone && !req.user.id)) {
            return res.status(401).json({ success: false, message: "Invalid session." });
        }

        const rawPhone = req.user.phone || '';
        const cleanPhone = rawPhone ? rawPhone.replace(/\D/g, '').slice(-10) : '';
        const phoneRegex = cleanPhone ? new RegExp(cleanPhone + '$') : null;
        const patientId = req.user.id || req.user._id;

        console.log("🔍 Searching for patient profile:", { patientId, cleanPhone });

        // 🚀 PERFORM LOOKUP by ID first, then Phone
        let patientDoc = null;
        if (patientId) {
            try {
                patientDoc = await Patient.findById(patientId);
            } catch (idErr) {
                console.warn("Invalid ObjectId in token, falling back to phone query:", idErr.message);
            }
        }

        const [regexMatchedProfiles, regexMatchedVisits, patientInvoices] = await Promise.all([
            phoneRegex ? Patient.find({ phone: phoneRegex }).sort({ updatedAt: -1 }) : Promise.resolve([]),
            phoneRegex ? MedicalRecord.find({ patientPhone: phoneRegex })
                .populate('clinicId', 'name address')
                .populate('doctorId', 'name specialization')
                .sort({ visitDate: -1 }) : Promise.resolve([]),
            phoneRegex ? PatientInvoice.find({ patientPhone: phoneRegex })
                .populate('clinicId', 'name address contactPhone clinicCode')
                .sort({ billingDate: -1 })
                .lean() : Promise.resolve([])
        ]);

        let lockerProfiles = regexMatchedProfiles || [];
        if (patientDoc && !lockerProfiles.some(p => p._id.toString() === patientDoc._id.toString())) {
            lockerProfiles.unshift(patientDoc);
        }

        // Fallback for mixed formatting: query standard Indian phone variants with indexed query
        if (cleanPhone && (!lockerProfiles || lockerProfiles.length === 0)) {
            const phoneVariants = [
                cleanPhone,
                `+91${cleanPhone}`,
                `91${cleanPhone}`,
                `0${cleanPhone}`,
                `+91 ${cleanPhone}`,
                `+91-${cleanPhone}`
            ];
            lockerProfiles = await Patient.find({ phone: { $in: phoneVariants } })
                .select('name phone age gender bloodGroup email address allergies dob documents vitals updatedAt')
                .sort({ updatedAt: -1 })
                .limit(20);
        }

        // Determine target patient profile (supports switching between family members via ?memberId=...)
        const requestedMemberId = req.query.memberId;
        let targetPatient = null;
        if (requestedMemberId) {
            try {
                targetPatient = await Patient.findOne({
                    _id: requestedMemberId,
                    $or: [
                        { _id: patientId },
                        { accountId: patientId }
                    ],
                    mergedInto: null
                });
            } catch (_) {}
        }

        if (!targetPatient) {
            // 1. Prioritize primary account
            const primaryInLocker = (lockerProfiles || []).find(p => p.isPrimaryAccount);
            // 2. Prioritize profile with a genuine non-generic name (not 'Patient', not 'Valued Patient')
            const nonGenericNameProfile = (lockerProfiles || []).find(p => 
                p.name && 
                p.name.trim().toLowerCase() !== 'patient' && 
                p.name.trim().toLowerCase() !== 'valued patient'
            );

            targetPatient = (patientDoc?.isPrimaryAccount ? patientDoc : null)
                || primaryInLocker
                || (patientDoc?.name && patientDoc.name.trim().toLowerCase() !== 'patient' && patientDoc.name.trim().toLowerCase() !== 'valued patient' ? patientDoc : null)
                || nonGenericNameProfile
                || patientDoc
                || lockerProfiles?.[0]
                || null;
        }

        if (!targetPatient) {
            return res.status(404).json({ success: false, message: 'Patient profile not found.' });
        }

        // Fetch linked family members for profile switching
        const primaryAccountId = targetPatient.accountId || (targetPatient.isPrimaryAccount ? targetPatient._id : patientId);
        let familyMembers = [];
        if (primaryAccountId) {
            familyMembers = await Patient.find({
                $or: [
                    { _id: primaryAccountId },
                    { accountId: primaryAccountId }
                ],
                mergedInto: null
            }).sort({ isPrimaryAccount: -1, createdAt: 1 });
        }

        // Determine whether this target patient is the primary account
        const isPrimaryTarget = Boolean(targetPatient.isPrimaryAccount || !targetPatient.accountId);

        // 🧩 Filter visits specifically for the active patient (by patientId or patientName)
        const targetPatientNameLower = (targetPatient.name || '').trim().toLowerCase();
        const matchedVisits = (regexMatchedVisits || []).filter(visit => {
            if (visit.patientId && targetPatient._id) {
                return visit.patientId.toString() === targetPatient._id.toString();
            }
            if (visit.patientName && targetPatientNameLower) {
                return visit.patientName.trim().toLowerCase() === targetPatientNameLower;
            }
            // Only fall back unattributed legacy records to the primary account
            return isPrimaryTarget;
        });

        const medicalRecordHistory = matchedVisits.map(visit => {
            const medicineData = (visit.medicines || []).map(m => ({
                name: m.name || '',
                strength: m.strength || m.amount || '',
                amount: m.amount || m.strength || '',
                whenToTake: m.whenToTake || m.time || '',
                time: m.time || m.whenToTake || '',
                beforeAfter: m.beforeAfter || '',
                duration: m.duration || m.total || '',
                total: m.total || m.duration || '',
                instructions: m.instructions || m.notes || ''
            }));
            return {
                visitId: visit._id,
                date: visit.visitDate,
                doctorName: visit.doctorId?.name || 'Unknown Doctor',
                doctorSpecialization: visit.doctorId?.specialization || '',
                clinicName: visit.clinicId?.name || 'Unknown Clinic',
                clinicAddress: visit.clinicId?.address || '',
                diagnosis: visit.diagnosis || visit.notes?.split('\n')[0] || 'Consultation Record',
                symptoms: visit.notes || '',
                notes: visit.notes || '',
                prescription: visit.notes || '',
                medicines: medicineData
            };
        });

        // Patient's own direct medicalHistory
        const directPatientHistory = (targetPatient.medicalHistory || []).map(h => ({
            visitId: h.visitId || h._id,
            date: h.date,
            doctorName: h.doctorName || 'Consultant Specialist',
            doctorSpecialization: '',
            clinicName: h.clinicName || 'Clinic Facility',
            clinicAddress: '',
            diagnosis: h.diagnosis || 'Clinical Consultation',
            symptoms: h.symptoms || '',
            notes: h.symptoms || h.prescription || '',
            prescription: h.prescription || '',
            medicines: (h.medicines || []).map(m => ({
                name: m.name || '',
                strength: m.strength || m.amount || '',
                amount: m.amount || m.strength || '',
                whenToTake: m.whenToTake || m.time || '',
                time: m.time || m.whenToTake || '',
                beforeAfter: m.beforeAfter || '',
                duration: m.duration || m.total || '',
                total: m.total || m.duration || '',
                instructions: m.instructions || m.notes || ''
            }))
        }));

        // Merge and deduplicate by visitId or timestamp+doctor
        const seenVisitKeys = new Set();
        const medicalHistory = [];
        for (const item of [...medicalRecordHistory, ...directPatientHistory]) {
            const idKey = item.visitId ? item.visitId.toString() : `${new Date(item.date).getTime()}_${item.doctorName}`;
            if (!seenVisitKeys.has(idKey)) {
                seenVisitKeys.add(idKey);
                medicalHistory.push(item);
            }
        }
        medicalHistory.sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0));

        // 🧩 Documents: strictly for this target patient (isolated from other family members)
        const toDocKey = (doc) => {
            if (doc?._id) return `id:${doc._id.toString()}`;
            if (doc?.publicId) return `public:${doc.publicId}`;
            return `url:${doc?.fileUrl || ''}`;
        };
        const rawDocs = targetPatient.documents || [];
        const documents = Array.from(
            new Map(rawDocs.map((doc) => [toDocKey(doc), doc])).values()
        ).sort((a, b) => new Date(b.uploadedAt || 0) - new Date(a.uploadedAt || 0));

        // 🧩 Vitals: strictly for this target patient
        const vitals = [...(targetPatient.vitals || [])]
            .sort((a, b) => new Date(b.recordedAt || 0) - new Date(a.recordedAt || 0));

        // 🧩 Invoices: filter for target patient
        const filteredInvoices = (patientInvoices || []).filter(inv => {
            if (inv.patientId && targetPatient._id) {
                return inv.patientId.toString() === targetPatient._id.toString();
            }
            if (inv.patientName && targetPatientNameLower) {
                return inv.patientName.trim().toLowerCase() === targetPatientNameLower;
            }
            return isPrimaryTarget;
        });

        // Resolve genuine name if targetPatient has generic 'Patient' or 'Valued Patient'
        let finalPatientName = targetPatient.name;
        const isGenericName = !finalPatientName || 
            finalPatientName.trim().toLowerCase() === 'patient' || 
            finalPatientName.trim().toLowerCase() === 'valued patient';

        if (isGenericName) {
            const betterProfile = (lockerProfiles || []).find(p => 
                p.name && 
                p.name.trim().toLowerCase() !== 'patient' && 
                p.name.trim().toLowerCase() !== 'valued patient'
            );
            if (betterProfile?.name) {
                finalPatientName = betterProfile.name.trim();
                // Auto-heal current document in DB so future queries return the real name immediately
                targetPatient.name = finalPatientName;
                targetPatient.save().catch(() => {});
            }
        }

        const responseData = {
            _id: targetPatient._id,
            name: finalPatientName || "Valued Patient",
            phone: targetPatient.phone || cleanPhone || req.user.phone,
            relationship: targetPatient.relationship || 'Self',
            isPrimaryAccount: Boolean(targetPatient.isPrimaryAccount),
            isMinor: Boolean(targetPatient.isMinor),
            guardianName: targetPatient.guardianName || null,
            email: targetPatient.email || "",
            age: targetPatient.age || null,
            yearOfBirth: targetPatient.yearOfBirth || null,
            gender: targetPatient.gender || null,
            bloodGroup: targetPatient.bloodGroup || null,
            address: targetPatient.address || "",
            allergies: targetPatient.allergies || "",
            dob: targetPatient.dob || null,
            documents: documents,
            medicalHistory: medicalHistory,
            visitHistory: medicalHistory,
            vitals: vitals,
            invoices: filteredInvoices,
            familyMembers: familyMembers.map(m => ({
                _id: m._id,
                name: m.name,
                relationship: m.relationship || (m.isPrimaryAccount ? 'Self' : 'Family Member'),
                isPrimaryAccount: Boolean(m.isPrimaryAccount),
                isMinor: Boolean(m.isMinor)
            })),
            lastUpdated: Date.now()
        };

        return res.status(200).json({
            success: true,
            data: responseData
        });

    } catch (error) {
        console.error("❌ Dual-Lookup Profile Error:", error.message);
        return res.status(500).json({ success: false, message: "Internal server error" });
    }
};

/**
 * @desc    Update Patient Basic Info
 */
exports.updatePatientProfile = async (req, res) => {
    try {
        const { name, age, gender, bloodGroup, bio, email, address, allergies, dob, patientId: reqPatientId, memberId } = req.body;
        
        // Find patient by target ID, token ID, or Phone
        const targetId = reqPatientId || memberId;
        const authId = req.user.id || req.user._id;
        const rawPhone = req.user.phone || '';
        const cleanPhone = rawPhone.replace(/\D/g, '').slice(-10);
        const phoneRegex = cleanPhone ? new RegExp(cleanPhone + '$') : null;

        let patient = null;
        if (targetId) {
            try {
                patient = await Patient.findById(targetId);
            } catch (e) {
                console.warn("Could not find patient by targetId:", e.message);
            }
        }

        if (!patient && authId) {
            try {
                patient = await Patient.findById(authId);
            } catch (e) {
                console.warn("Could not find patient by ObjectId:", e.message);
            }
        }

        if (!patient && phoneRegex) {
            patient = await Patient.findOne({ phone: phoneRegex }).sort({ updatedAt: -1 });
        }

        if (!patient && cleanPhone) {
            patient = await Patient.findOne({ phone: cleanPhone }).sort({ updatedAt: -1 });
        }

        if (!patient) {
            // Create patient record if it didn't exist yet for this authenticated user
            patient = new Patient({
                phone: cleanPhone || rawPhone,
                name: name || "Valued Patient"
            });
        }

        // Update fields safely
        if (name !== undefined) patient.name = name.trim();
        if (age !== undefined) {
            const parsedAge = (age !== null && age !== '' && !isNaN(Number(age))) ? parseInt(age, 10) : null;
            patient.age = parsedAge;
            if (parsedAge) {
                patient.yearOfBirth = new Date().getFullYear() - parsedAge;
            }
        }
        if (gender !== undefined) {
            patient.gender = ['Male', 'Female', 'Other'].includes(gender) ? gender : undefined;
        }
        if (bloodGroup !== undefined) patient.bloodGroup = bloodGroup ? bloodGroup.trim() : null;
        if (bio !== undefined) patient.bio = bio;
        if (email !== undefined) patient.email = email ? email.trim() : '';
        if (address !== undefined) patient.address = address ? address.trim() : '';
        if (allergies !== undefined) patient.allergies = allergies ? allergies.trim() : '';
        if (dob !== undefined) patient.dob = dob ? new Date(dob) : null;

        await patient.save();

        // 📢 SOCKET UPDATE: If a doctor or client is currently listening
        if (req.io && patient) {
            req.io.to(patient._id.toString()).emit('patientProfileUpdated', patient);
        }

        return res.status(200).json({ 
            success: true, 
            message: "Profile updated successfully",
            data: {
                _id: patient._id,
                name: patient.name,
                phone: patient.phone,
                email: patient.email,
                age: patient.age,
                gender: patient.gender,
                bloodGroup: patient.bloodGroup,
                address: patient.address,
                allergies: patient.allergies,
                dob: patient.dob
            }
        });
    } catch (error) {
        console.error("Update patient profile error:", error);
        return res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * @desc    Upload a document/report to patient's Health Locker
 * @route   POST /api/auth/patient/upload-document
 * @access  Private (Patient)
 */
exports.uploadDocument = async (req, res) => {
    try {
        const patientId = req.user.id || req.user._id;
        const rawPhone = req.user.phone || '';
        const cleanPhone = rawPhone ? rawPhone.replace(/\D/g, '').slice(-10) : '';
        const phoneRegex = cleanPhone ? new RegExp(cleanPhone + '$') : null;
        const targetMemberId = req.body.memberId || req.body.patientId;

        let patient = null;
        if (targetMemberId) {
            try {
                patient = await Patient.findOne({
                    _id: targetMemberId,
                    $or: [{ _id: patientId }, { accountId: patientId }]
                });
            } catch (_) {}
            if (!patient) {
                try {
                    patient = await Patient.findById(targetMemberId);
                } catch (_) {}
            }
        }

        if (!patient && patientId) {
            try {
                patient = await Patient.findById(patientId);
            } catch (_) {}
        }

        if (!patient && phoneRegex) {
            patient = await Patient.findOne({ phone: phoneRegex }).sort({ updatedAt: -1 });
        }

        if (!patient && cleanPhone) {
            patient = await Patient.findOne({ phone: cleanPhone }).sort({ updatedAt: -1 });
        }

        if (!patient) {
            return res.status(404).json({ success: false, message: "Patient profile not found" });
        }

        // File is processed by multer-storage-cloudinary and available as req.file
        if (!req.file) {
            return res.status(400).json({ success: false, message: "No file uploaded" });
        }

        const { title, fileType } = req.body;
        const fileUrl = req.file.path || req.file.secure_url || req.file.url;

        const newDocument = {
            title: (title && title.trim()) || req.file.originalname || 'Health Document',
            fileUrl: fileUrl,
            fileType: fileType || (req.file.mimetype?.includes('pdf') ? 'PDF' : 'Lab Report'),
            uploadedAt: new Date()
        };

        if (!Array.isArray(patient.documents)) {
            patient.documents = [];
        }

        patient.documents.push(newDocument);
        await patient.save();

        res.status(201).json({
            success: true,
            message: "Document uploaded successfully",
            data: newDocument
        });
    } catch (error) {
        console.error('Upload Document Error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
};

/**
 * @desc    Mark a patient's appointment as Cancelled by queueId
 * @route   PATCH /api/auth/patient/cancel-appointment/:queueId
 * @access  Private (Patient)
 */
exports.cancelAppointmentStatus = async (req, res) => {
    try {
        const { queueId } = req.params;
        const patientId = req.user.id;
        const cleanPhone = req.user.phone.replace(/\D/g, '').slice(-10);
        const phoneRegex = new RegExp(cleanPhone + '$');

        let patient = await Patient.findById(patientId);
        if (!patient) {
            patient = await Patient.findOne({ phone: phoneRegex });
        }

        if (!patient) {
            return res.status(404).json({ success: false, message: "Patient not found" });
        }

        // Find the appointment in the patient's appointments array
        const appointment = patient.appointments.find(
            (a) => a.queueId?.toString() === queueId || a._id?.toString() === queueId
        );

        if (appointment) {
            appointment.status = 'Cancelled';
            await patient.save();
        }

        res.status(200).json({ success: true, message: "Appointment cancelled" });
    } catch (error) {
        console.error('Cancel Appointment Status Error:', error);
        res.status(500).json({ success: false, message: error.message });
    }
};