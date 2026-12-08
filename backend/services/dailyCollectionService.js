import Payment from "../models/Payment/Payment.js";
import Centre from "../models/Master_data/Centre.js";
import mongoose from "mongoose";
import CentreTarget from "../models/Sales/CentreTarget.js";
import DailyTarget from "../models/Sales/DailyTarget.js";
import Zone from "../models/Zone.js";
import User from "../models/User.js";

const normalizeCentreName = (name) => String(name || "").trim().replace(/\s+/g, " ").toUpperCase();

const getDailyAchievedForMonth = async (startDate, endDate) => {
    try {
        const result = await Payment.aggregate([
            {
                $match: {
                    billId: { $exists: true, $nin: [null, "", "-"] },
                    status: { $in: ["PAID", "PARTIAL"] },
                    $or: [
                        { paidDate: { $gte: startDate, $lte: endDate } },
                        { clearedOrRejectedDate: { $gte: startDate, $lte: endDate } },
                        { receivedDate: { $gte: startDate, $lte: endDate } },
                        { createdAt: { $gte: startDate, $lte: endDate } }
                    ]
                }
            },
            {
                $addFields: {
                    effectiveDate: {
                        $cond: {
                            if: { $eq: ["$paymentMethod", "CHEQUE"] },
                            then: {
                                $ifNull: [
                                    { $toDate: "$clearedOrRejectedDate" },
                                    { $toDate: "$paidDate" }
                                ]
                            },
                            else: { $ifNull: ["$paidDate", "$receivedDate", "$createdAt"] }
                        }
                    }
                }
            },
            {
                $match: {
                    effectiveDate: { $gte: startDate, $lte: endDate }
                }
            },
            {
                $lookup: {
                    from: "admissions",
                    localField: "admission",
                    foreignField: "_id",
                    as: "admissionInfoNormal"
                }
            },
            {
                $lookup: {
                    from: "boardcourseadmissions",
                    localField: "admission",
                    foreignField: "_id",
                    as: "admissionInfoBoard"
                }
            },
            {
                $lookup: {
                    from: "pntsestudents",
                    localField: "admission",
                    foreignField: "_id",
                    as: "admissionInfoPntse"
                }
            },
            {
                $lookup: {
                    from: "pmostudents",
                    localField: "admission",
                    foreignField: "_id",
                    as: "admissionInfoPmo"
                }
            },
            {
                $addFields: {
                    admissionDetails: {
                        $ifNull: [
                            { $arrayElemAt: ["$admissionInfoNormal", 0] },
                            { $arrayElemAt: ["$admissionInfoBoard", 0] },
                            { $arrayElemAt: ["$admissionInfoPntse", 0] },
                            { $arrayElemAt: ["$admissionInfoPmo", 0] }
                        ]
                    }
                }
            },
            { $unwind: "$admissionDetails" },
            {
                $lookup: {
                    from: "centreschemas",
                    localField: "admissionDetails.centre",
                    foreignField: "_id",
                    as: "pntseCentreInfo"
                }
            },
            {
                $addFields: {
                    "admissionDetails.centre": {
                        $cond: {
                            if: { $gt: [{ $size: "$pntseCentreInfo" }, 0] },
                            then: { $arrayElemAt: ["$pntseCentreInfo.centreName", 0] },
                            else: "$admissionDetails.centre"
                        }
                    }
                }
            },
            {
                $addFields: {
                    effectiveCentre: {
                        $ifNull: ["$centre", "$admissionDetails.centre"]
                    },
                    revenueBase: {
                        $cond: [
                            { $regexMatch: { input: { $ifNull: ["$effectiveCentre", ""] }, regex: "phsps", options: "i" } },
                            "$paidAmount",
                            {
                                $cond: [
                                    { $gt: ["$courseFee", 0] },
                                    "$courseFee",
                                    { $divide: ["$paidAmount", 1.18] }
                                ]
                            }
                        ]
                    }
                }
            },
            {
                $group: {
                    _id: {
                        centre: "$effectiveCentre",
                        day: { $dayOfMonth: { date: "$effectiveDate", timezone: "+05:30" } }
                    },
                    totalExclGST: { $sum: "$revenueBase" }
                }
            }
        ]);
        return result;
    } catch (err) {
        console.error("getDailyAchievedForMonth error:", err);
        return [];
    }
};

const buildFixedWeeks = (year, monthIndex) => {
    const daysInMonth = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
    const dayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

    const periods = [];
    let weekNum = 1;
    let startDay = 1;

    while (startDay <= daysInMonth) {
        let endDay = startDay;
        while (endDay < daysInMonth) {
            const date = new Date(Date.UTC(year, monthIndex, endDay));
            if (date.getUTCDay() === 0) { // Sunday ends the week
                break;
            }
            endDay++;
        }

        periods.push({
            weekNumber: weekNum,
            start: startDay,
            end: endDay
        });

        startDay = endDay + 1;
        weekNum++;
    }

    return periods
        .filter(p => p.start <= daysInMonth)
        .map(p => {
            const actualEnd = Math.min(p.end, daysInMonth);
            const days = [];
            for (let d = p.start; d <= actualEnd; d++) {
                const date = new Date(Date.UTC(year, monthIndex, d));
                const dow  = date.getUTCDay(); // 0=Sun … 6=Sat
                days.push({
                    day:       d,
                    dayName:   dayNames[dow],
                    isWeekend: dow === 0 || dow === 6,
                    isEmpty:   false
                });
            }
            return {
                weekNumber: p.weekNumber,
                startDay:   p.start,
                endDay:     actualEnd,
                actualDays: days.length,
                days
            };
        });
};


export const getCentreDailyTargetsOnly = async ({ startDate, endDate, date, centreIds }) => {
    const cleanDateStr = (d) => {
        if (!d) return null;
        if (typeof d === "string") {
            const trimmed = d.trim();
            if (!trimmed) return null;
            const dmy = trimmed.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
            if (dmy) {
                const [_, day, month, year] = dmy;
                return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
            }
            const ymd = trimmed.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
            if (ymd) {
                const [_, year, month, day] = ymd;
                return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
            }
            const dateObj = new Date(trimmed);
            if (!isNaN(dateObj.getTime())) {
                return dateObj.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
            }
            return trimmed.includes("T") ? trimmed.split("T")[0] : trimmed;
        }
        const dateObj = new Date(d);
        if (isNaN(dateObj.getTime())) return null;
        return dateObj.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
    };

    let selectedDateStr;
    if (startDate && endDate) {
        selectedDateStr = cleanDateStr(endDate);
    } else if (date) {
        selectedDateStr = cleanDateStr(date);
    } else {
        selectedDateStr = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
    }

    const allCentres = await Centre.find({}).select("centreName").lean();

    const [year, monthNum, selectedDayNum] = selectedDateStr.split('-').map(Number);
    const monthIndex = monthNum - 1;
    const daysInMonth = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();

    const mm = String(monthNum).padStart(2, '0');
    const lastDayStr = String(daysInMonth).padStart(2, '0');
    const startOfMonth = new Date(`${year}-${mm}-01T00:00:00+05:30`);
    const endOfMonth = new Date(`${year}-${mm}-${lastDayStr}T23:59:59.999+05:30`);

    const monthCustomTargets = await DailyTarget.find({
        date: { $gte: startOfMonth, $lte: endOfMonth }
    }).sort({ date: -1 }).populate({ path: "centre", select: "centreName", model: "CentreSchema" }).lean();

    const getDayOfMonthIST = (d) => {
        if (!d) return 1;
        const dateObj = typeof d === "string" ? new Date(d) : d;
        const istStr = dateObj.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
        return Number(istStr.split("-")[2]);
    };

    const customTargetsByCentre = {};
    (monthCustomTargets || []).forEach(dt => {
        const cId = dt.centre?._id?.toString() || dt.centre?.toString();
        const cName = normalizeCentreName(dt.centre?.centreName);
        const dayNum = getDayOfMonthIST(dt.date);
        const amt = Number(dt.targetAmount);
        if (!isNaN(amt)) {
            if (cId) {
                if (!customTargetsByCentre[cId]) customTargetsByCentre[cId] = {};
                customTargetsByCentre[cId][dayNum] = amt;
            }
            if (cName) {
                if (!customTargetsByCentre[cName]) customTargetsByCentre[cName] = {};
                customTargetsByCentre[cName][dayNum] = amt;
            }
        }
    });

    const achievementMap = {};
    const dailyRaw = await getDailyAchievedForMonth(startOfMonth, endOfMonth);
    dailyRaw.forEach(d => {
        const cName = normalizeCentreName(d._id.centre);
        const dayNum = d._id.day;
        if (cName) {
            if (!achievementMap[cName]) achievementMap[cName] = {};
            achievementMap[cName][dayNum] = (achievementMap[cName][dayNum] || 0) + (d.totalExclGST || 0);
        }
    });

    const fixedWeeks = buildFixedWeeks(year, monthIndex);

    const now = new Date();
    const nowISTStr = now.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
    const [curYear, curMonth, curDay] = nowISTStr.split('-').map(Number);

    const isMonthInPast = year < curYear || (year === curYear && monthNum < curMonth);
    const isCurrentMonth = year === curYear && monthNum === curMonth;

    const isWeekFinished = (week) => {
        if (isMonthInPast) return true;
        if (isCurrentMonth) {
            return week.endDay < curDay;
        }
        return false;
    };

    const computeEngine = (getBaseTarget, dayMap) => {
        const daysResult = {};
        let carryoverAdjustment = 0;

        for (const week of fixedWeeks) {
            const weekTotalBase = week.days.reduce((sum, d) => sum + getBaseTarget(d.day), 0);
            const daysCount = week.actualDays;

            const weekDaysData = week.days.map(dObj => {
                const manualBase = getBaseTarget(dObj.day);
                let dailyAdjustment = 0;

                if (carryoverAdjustment > 0) {
                    dailyAdjustment = daysCount > 0 ? (carryoverAdjustment / daysCount) : 0;
                } else if (carryoverAdjustment < 0) {
                    dailyAdjustment = weekTotalBase > 0
                        ? (carryoverAdjustment * (manualBase / weekTotalBase))
                        : (daysCount > 0 ? (carryoverAdjustment / daysCount) : 0);
                }

                let effectiveBase;
                if (carryoverAdjustment < 0 && manualBase > 0) {
                    const minFloor = Math.round(manualBase * 0.25);
                    effectiveBase = Math.max(minFloor, manualBase + dailyAdjustment);
                } else {
                    effectiveBase = Math.max(0, manualBase + dailyAdjustment);
                }

                const achieved = dayMap[dObj.day] || 0;
                return {
                    day: dObj.day,
                    dayName: dObj.dayName,
                    isWeekend: dObj.isWeekend,
                    manualBase,
                    effectiveBase,
                    dailyAdj: dailyAdjustment,
                    achieved
                };
            });

            let runningShortfall = 0;

            for (const d of weekDaysData) {
                const rawTarget = d.effectiveBase + runningShortfall;
                let finalTarget;
                if (rawTarget < d.manualBase && d.manualBase > 0) {
                    const minFloor = Math.round(d.manualBase * 0.25);
                    finalTarget = Math.round(Math.max(minFloor, rawTarget));
                } else {
                    finalTarget = Math.round(Math.max(0, rawTarget));
                }

                let shortfallAdded = 0;
                if (finalTarget > d.manualBase) {
                    shortfallAdded = Math.round(finalTarget - d.manualBase);
                } else if (finalTarget < d.manualBase) {
                    shortfallAdded = Math.round(finalTarget - d.manualBase);
                }

                daysResult[d.day] = {
                    finalTarget,
                    baseTarget: Math.round(d.manualBase),
                    effectiveBaseTarget: Math.round(d.effectiveBase),
                    shortfallAdded,
                    isWeekend: d.isWeekend,
                    dayName: d.dayName
                };

                const isDayPastOrToday = isMonthInPast || (isCurrentMonth && d.day <= curDay);
                if (isDayPastOrToday) {
                    runningShortfall = rawTarget - d.achieved;
                }
            }

            const weekTotalTarget = weekDaysData.reduce((sum, d) => sum + d.effectiveBase, 0);
            const weekTotalAchieved = weekDaysData.reduce((sum, d) => sum + d.achieved, 0);

            if (isWeekFinished(week)) {
                carryoverAdjustment = weekTotalTarget - weekTotalAchieved;
            } else {
                carryoverAdjustment = 0;
            }
        }

        return daysResult;
    };

    const computeCentreTargetsForMonth = (centreDoc) => {
        const cId = centreDoc._id?.toString();
        const cName = centreDoc.centreName?.trim() || "";
        const cNameUpper = normalizeCentreName(cName);
        const dayMap = achievementMap[cNameUpper] || {};

        const getManualBaseTarget = (d) => {
            return customTargetsByCentre[cId]?.[d] ?? customTargetsByCentre[cNameUpper]?.[d] ?? 0;
        };

        if (/shyam/i.test(cName)) {
            const zeroDaysResult = {};
            for (const week of fixedWeeks) {
                for (const d of week.days) {
                    zeroDaysResult[d.day] = {
                        finalTarget: 0,
                        baseTarget: 0,
                        effectiveBaseTarget: 0,
                        shortfallAdded: 0,
                        isWeekend: d.isWeekend,
                        dayName: d.dayName
                    };
                }
            }
            return zeroDaysResult;
        }

        if (/dumdum/i.test(cName)) {
            const shyamMap = achievementMap["SHYAMBAZAR"] || {};
            const dBase = (d) => Math.round(getManualBaseTarget(d) * 0.8);
            const sBase = (d) => getManualBaseTarget(d) - dBase(d);

            const dResult = computeEngine(dBase, dayMap);
            const sResult = computeEngine(sBase, shyamMap);

            const mergedResult = {};
            for (const week of fixedWeeks) {
                for (const d of week.days) {
                    const dr = dResult[d.day] || { finalTarget: 0, baseTarget: 0, effectiveBaseTarget: 0, shortfallAdded: 0 };
                    const sr = sResult[d.day] || { finalTarget: 0, baseTarget: 0, effectiveBaseTarget: 0, shortfallAdded: 0 };
                    const totalBase = getManualBaseTarget(d.day);
                    const totalAdj = dr.shortfallAdded + sr.shortfallAdded;
                    mergedResult[d.day] = {
                        finalTarget: dr.finalTarget + sr.finalTarget,
                        baseTarget: totalBase,
                        effectiveBaseTarget: dr.effectiveBaseTarget + sr.effectiveBaseTarget,
                        shortfallAdded: totalAdj,
                        isWeekend: d.isWeekend,
                        dayName: d.dayName
                    };
                }
            }
            return mergedResult;
        }

        return computeEngine(getManualBaseTarget, dayMap);
    };

    const centreTargets = {};
    const isDateRange = startDate && endDate && cleanDateStr(startDate) !== cleanDateStr(endDate);

    if (isDateRange) {
        const sStr = cleanDateStr(startDate);
        const eStr = cleanDateStr(endDate);
        const [sYear, sMonth, sDay] = sStr.split('-').map(Number);
        const [eYear, eMonth, eDay] = eStr.split('-').map(Number);

        const daysInRange = [];
        let cur = new Date(Date.UTC(sYear, sMonth - 1, sDay));
        const endAnchor = new Date(Date.UTC(eYear, eMonth - 1, eDay));
        while (cur <= endAnchor) {
            if (cur.getUTCMonth() === monthIndex && cur.getUTCFullYear() === year) {
                daysInRange.push(cur.getUTCDate());
            }
            cur.setUTCDate(cur.getUTCDate() + 1);
        }

        allCentres.forEach(c => {
            if (!c.centreName) return;
            const name = c.centreName;
            if (centreIds || (!/franchise/i.test(name) && !/phsps/i.test(name) && !/rkm/i.test(name))) {
                const daysMap = computeCentreTargetsForMonth(c);
                let rangeSum = 0;
                daysInRange.forEach(dNum => {
                    const res = daysMap[dNum];
                    if (res) {
                        rangeSum += (res.effectiveBaseTarget !== undefined ? res.effectiveBaseTarget : res.baseTarget);
                    }
                });
                centreTargets[name] = rangeSum;
            }
        });
    } else {
        allCentres.forEach(c => {
            if (!c.centreName) return;
            const name = c.centreName;
            if (centreIds || (!/franchise/i.test(name) && !/phsps/i.test(name) && !/rkm/i.test(name))) {
                const daysMap = computeCentreTargetsForMonth(c);
                const res = daysMap[selectedDayNum] || { finalTarget: 0 };
                centreTargets[name] = res.finalTarget;
            }
        });
    }

    return centreTargets;
};

export const getDailyCollectionReportData = async ({ query, user }) => {
    const {
        date,
        startDate,
        endDate,
        centreIds,
        courseIds,
        examTagId,
        session,
        departmentIds,
        paymentMode,
        transactionType,
        search
    } = query;

    const cleanDateStr = (d) => {
        if (!d) return null;
        if (typeof d === "string") {
            const trimmed = d.trim();
            if (!trimmed) return null;
            // Handle DD-MM-YYYY or DD/MM/YYYY
            const dmy = trimmed.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
            if (dmy) {
                const [_, day, month, year] = dmy;
                return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
            }
            // Handle YYYY-MM-DD or YYYY/MM/DD
            const ymd = trimmed.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
            if (ymd) {
                const [_, year, month, day] = ymd;
                return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
            }
            const dateObj = new Date(trimmed);
            if (!isNaN(dateObj.getTime())) {
                return dateObj.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
            }
            return trimmed.includes("T") ? trimmed.split("T")[0] : trimmed;
        }
        const dateObj = new Date(d);
        if (isNaN(dateObj.getTime())) return null;
        return dateObj.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
    };

    let startOfDay;
    let endOfDay;
    let selectedDateStr;

    if (startDate && endDate) {
        const sStr = cleanDateStr(startDate);
        const eStr = cleanDateStr(endDate);
        startOfDay = new Date(`${sStr}T00:00:00+05:30`);
        endOfDay = new Date(`${eStr}T23:59:59.999+05:30`);
        selectedDateStr = eStr;
    } else if (date) {
        const dStr = cleanDateStr(date);
        startOfDay = new Date(`${dStr}T00:00:00+05:30`);
        endOfDay = new Date(`${dStr}T23:59:59.999+05:30`);
        selectedDateStr = dStr;
    } else {
        const now = new Date();
        const nowISTStr = now.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
        startOfDay = new Date(`${nowISTStr}T00:00:00+05:30`);
        endOfDay = new Date(`${nowISTStr}T23:59:59.999+05:30`);
        selectedDateStr = nowISTStr;
    }

    // Base Payment Filter (Only show transactions where a bill has been generated)
    const paymentMatch = {
        paidAmount: { $gte: 0 },
        billId: { $regex: /^PATH/i },
        // Only include cleared/paid transactions. PENDING_CLEARANCE cheques are excluded
        // until the cheque is cleared in Cheque Management (at which point status becomes PAID)
        status: { $in: ["PAID", "PARTIAL"] }
    };

    if (paymentMode) {
        const modes = typeof paymentMode === "string" ? paymentMode.split(",") : paymentMode;
        paymentMatch.paymentMethod = { $in: modes };
    }

    if (transactionType) {
        const types = typeof transactionType === "string" ? transactionType.split(",") : transactionType;
        const lowerTypes = types.map(t => t.toLowerCase());
        const typeCriteria = [];
        if (lowerTypes.includes("initial")) typeCriteria.push({ installmentNumber: 0 });
        if (lowerTypes.includes("emi")) typeCriteria.push({ installmentNumber: { $gt: 0 } });
        if (typeCriteria.length === 1) {
            Object.assign(paymentMatch, typeCriteria[0]);
        } else if (typeCriteria.length > 1) {
            paymentMatch.$or = paymentMatch.$or.concat(typeCriteria);
        }
    }

    let admissionMatch = {};
    let departmentMatch = {};

    // Resolve Centre Names for filtering and active centres
    const allCentres = await Centre.find({}).select("centreName");
    const allCentreNames = allCentres.map(c => c.centreName);
    const canonicalCentreMap = new Map();
    allCentres.forEach(c => {
        if (c.centreName) {
            canonicalCentreMap.set(normalizeCentreName(c.centreName), c.centreName);
        }
    });
    const resolveCanonicalCentre = (name) => {
        if (!name) return name;
        return canonicalCentreMap.get(normalizeCentreName(name)) || String(name).trim().replace(/\s+/g, " ");
    };

    const rawRole = user?.role || "";
    const userRole = String(rawRole).toLowerCase().replace(/[\s\-_]+/g, "");
    const isSuperAdmin = userRole === "superadmin" || userRole === "admin" || userRole === "ceo" || userRole === "accounts" || userRole.includes("admin") || rawRole === "superAdmin";

    let allowedCentreNames = [];
    if (!isSuperAdmin) {
        const userCentreIds = Array.isArray(user.centres) ? user.centres : [];
        const userCentres = await Centre.find({ _id: { $in: userCentreIds } }).select("centreName");
        allowedCentreNames = userCentres.map(c => c.centreName);
    }

    const buildCentreRegexes = (names) => names.filter(Boolean).map(n => {
        const escaped = n.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const normalizedPattern = escaped.replace(/\s+/g, '\\s+');
        return new RegExp(`^\\s*${normalizedPattern}\\s*$`, 'i');
    });

    if (centreIds) {
        const ids = typeof centreIds === 'string' ? centreIds.split(',') : centreIds;
        const validIds = ids.filter(id => mongoose.Types.ObjectId.isValid(id.trim())).map(id => new mongoose.Types.ObjectId(id.trim()));
        if (validIds.length > 0) {
            const requestedCentres = await Centre.find({ _id: { $in: validIds } }).select("centreName");
            const requestedNames = requestedCentres.map(c => c.centreName);
            if (!isSuperAdmin) {
                const finalNames = requestedNames.filter(name => allowedCentreNames.includes(name));
                admissionMatch["effectiveCentre"] = { $in: finalNames.length > 0 ? buildCentreRegexes(finalNames) : ["__NO_MATCH__"] };
            } else {
                admissionMatch["effectiveCentre"] = { $in: requestedNames.length > 0 ? buildCentreRegexes(requestedNames) : ["__NO_MATCH__"] };
            }
        }
    } else {
        const defaultAllCentreNames = allCentreNames.filter(name => name && !/franchise/i.test(name));
        const defaultAllowedCentreNames = allowedCentreNames.filter(name => name && !/franchise/i.test(name));
        if (!isSuperAdmin) {
            admissionMatch["effectiveCentre"] = { $in: defaultAllowedCentreNames.length > 0 ? buildCentreRegexes(defaultAllowedCentreNames) : ["__NO_MATCH__"] };
        } else {
            admissionMatch["effectiveCentre"] = { $in: defaultAllCentreNames.length > 0 ? buildCentreRegexes(defaultAllCentreNames) : ["__NO_MATCH__"] };
        }
    }

    if (session) {
        const sessionValues = typeof session === 'string' ? session.split(',').map(s => s.trim()).filter(Boolean) : Array.isArray(session) ? session : [];
        if (sessionValues.length > 0) {
            admissionMatch["admissionInfo.academicSession"] = { $in: sessionValues };
        }
    }

    if (examTagId) {
        const tagValues = typeof examTagId === 'string' ? examTagId.split(',') : examTagId;
        const validTagIds = (Array.isArray(tagValues) ? tagValues : [tagValues])
            .map(id => String(id).trim())
            .filter(id => mongoose.Types.ObjectId.isValid(id))
            .map(id => new mongoose.Types.ObjectId(id));
        if (validTagIds.length > 0) {
            admissionMatch["admissionInfo.examTag"] = { $in: validTagIds };
        }
    }

    if (courseIds) {
        const ids = typeof courseIds === 'string' ? courseIds.split(',') : courseIds;
        const validIds = ids.filter(id => mongoose.Types.ObjectId.isValid(id.trim())).map(id => new mongoose.Types.ObjectId(id.trim()));
        if (validIds.length > 0) {
            admissionMatch.$or = admissionMatch.$or || [];
            admissionMatch.$or.push({ "admissionInfo.course": { $in: validIds } });
            admissionMatch.$or.push({ "admissionInfo.board": { $in: validIds } });
        }
    }

    if (departmentIds) {
        const ids = typeof departmentIds === 'string' ? departmentIds.split(',') : departmentIds;
        const validIds = ids.filter(id => mongoose.Types.ObjectId.isValid(id.trim())).map(id => new mongoose.Types.ObjectId(id.trim()));
        if (validIds.length > 0) {
            departmentMatch.$or = [
                { "courseInfo.department": { $in: validIds } },
                { "admissionInfo.department": { $in: validIds } }
            ];
        }
    }

    const searchMatch = {};
    if (search) {
        const regex = { $regex: search, $options: "i" };
        searchMatch.$or = [
            { billId: regex },
            { transactionId: regex },
            { "admissionInfo.admissionNumber": regex },
            { "studentName": regex }
        ];
    }

    const aggregateMatch = [];
    if (Object.keys(admissionMatch).length > 0) aggregateMatch.push(admissionMatch);
    if (Object.keys(departmentMatch).length > 0) aggregateMatch.push(departmentMatch);
    if (Object.keys(searchMatch).length > 0) aggregateMatch.push(searchMatch);

    const finalMatchStage = aggregateMatch.length > 0 ? { $match: { $and: aggregateMatch } } : { $match: {} };

    const paymentReportPipeline = [
        { $match: paymentMatch },
        {
            $addFields: {
                effectiveDate: {
                    $cond: {
                        if: { $eq: ["$paymentMethod", "CHEQUE"] },
                        then: {
                            $ifNull: [
                                { $toDate: "$clearedOrRejectedDate" },
                                { $toDate: "$paidDate" }
                            ]
                        },
                        else: { $ifNull: [{ $toDate: "$paidDate" }, { $toDate: "$receivedDate" }, "$createdAt"] }
                    }
                }
            }
        },
        {
            $match: {
                effectiveDate: { $gte: startOfDay, $lte: endOfDay }
            }
        },
        {
            $lookup: {
                from: "admissions",
                localField: "admission",
                foreignField: "_id",
                as: "admissionInfoNormal"
            }
        },
        {
            $lookup: {
                from: "boardcourseadmissions",
                localField: "admission",
                foreignField: "_id",
                as: "admissionInfoBoard"
            }
        },
        {
            $lookup: {
                from: "pntsestudents",
                localField: "admission",
                foreignField: "_id",
                as: "admissionInfoPntse"
            }
        },
        {
            $lookup: {
                from: "pmostudents",
                localField: "admission",
                foreignField: "_id",
                as: "admissionInfoPmo"
            }
        },
        {
            $addFields: {
                admissionInfo: {
                    $ifNull: [
                        { $arrayElemAt: ["$admissionInfoNormal", 0] },
                        { $arrayElemAt: ["$admissionInfoBoard", 0] },
                        { $arrayElemAt: ["$admissionInfoPntse", 0] },
                        { $arrayElemAt: ["$admissionInfoPmo", 0] }
                    ]
                }
            }
        },
        { $unwind: { path: "$admissionInfo", preserveNullAndEmptyArrays: true } },
        {
            $lookup: {
                from: "centreschemas",
                localField: "admissionInfo.centre",
                foreignField: "_id",
                as: "pntseCentreInfo"
            }
        },
        {
            $addFields: {
                "admissionInfo.centre": {
                    $cond: {
                        if: { $gt: [{ $size: "$pntseCentreInfo" }, 0] },
                        then: { $arrayElemAt: ["$pntseCentreInfo.centreName", 0] },
                        else: "$admissionInfo.centre"
                    }
                }
            }
        },
        {
            $addFields: {
                effectiveCentre: {
                    $ifNull: ["$centre", "$admissionInfo.centre"]
                }
            }
        },
        {
            $lookup: {
                from: "allocations",
                localField: "billId",
                foreignField: "billNumber",
                as: "inventoryAllocation"
            }
        },
        {
            $lookup: {
                from: "students",
                localField: "admissionInfo.student",
                foreignField: "_id",
                as: "studentInfoNormal"
            }
        },
        {
            $lookup: {
                from: "students",
                localField: "admissionInfo.studentId",
                foreignField: "_id",
                as: "studentInfoBoard"
            }
        },
        {
            $lookup: {
                from: "students",
                localField: "admission",
                foreignField: "_id",
                as: "studentInfoDirect"
            }
        },
        {
            $lookup: {
                from: "students",
                localField: "inventoryAllocation.student",
                foreignField: "_id",
                as: "studentInfoAlloc"
            }
        },
        {
            $addFields: {
                studentInfo: {
                    $ifNull: [
                        { $arrayElemAt: ["$studentInfoNormal", 0] },
                        { $arrayElemAt: ["$studentInfoBoard", 0] },
                        { $arrayElemAt: ["$studentInfoDirect", 0] },
                        { $arrayElemAt: ["$studentInfoAlloc", 0] }
                    ]
                }
            }
        },
        {
            $lookup: {
                from: "admissions",
                localField: "inventoryAllocation.admission",
                foreignField: "_id",
                as: "admissionInfoAlloc"
            }
        },
        {
            $lookup: {
                from: "admissions",
                localField: "studentInfo._id",
                foreignField: "student",
                as: "admissionInfoFromStudent"
            }
        },
        {
            $addFields: {
                admissionInfo: {
                    $ifNull: [
                        "$admissionInfo",
                        { $arrayElemAt: ["$admissionInfoAlloc", 0] },
                        { $arrayElemAt: ["$admissionInfoFromStudent", 0] }
                    ]
                }
            }
        },
        {
            $lookup: {
                from: "courses",
                localField: "admissionInfo.course",
                foreignField: "_id",
                as: "courseInfo"
            }
        },
        {
            $unwind: {
                path: "$courseInfo",
                preserveNullAndEmptyArrays: true
            }
        },
        {
            $lookup: {
                from: "courses",
                localField: "boardCourseName",
                foreignField: "courseName",
                as: "courseByName"
            }
        },
        {
            $addFields: {
                courseInfo: {
                    $ifNull: [
                        "$courseInfo",
                        { $arrayElemAt: ["$courseByName", 0] }
                    ]
                }
            }
        },
        {
            $lookup: {
                from: "users",
                localField: "recordedBy",
                foreignField: "_id",
                as: "userInfo"
            }
        },
        {
            $lookup: {
                from: "departments",
                localField: "admissionInfo.department",
                foreignField: "_id",
                as: "departmentInfo"
            }
        },
        {
            $addFields: {
                inventoryCourseName: {
                    $cond: {
                        if: {
                            $or: [
                                { $gt: [{ $size: { $ifNull: ["$inventoryAllocation", []] } }, 0] },
                                { $regexMatch: { input: { $ifNull: ["$remarks", ""] }, regex: "Inventory Store Allotment", options: "i" } }
                            ]
                        },
                        then: {
                            $ifNull: [
                                "$boardCourseName",
                                {
                                    $let: {
                                        vars: { alloc: { $arrayElemAt: ["$inventoryAllocation", 0] } },
                                        in: {
                                            $reduce: {
                                                input: "$$alloc.items",
                                                initialValue: "",
                                                in: {
                                                    $cond: {
                                                        if: { $eq: ["$$value", ""] },
                                                        then: { $concat: ["$$this.itemName", " (x", { $toString: "$$this.quantity" }, ")"] },
                                                        else: { $concat: ["$$value", ", ", "$$this.itemName", " (x", { $toString: "$$this.quantity" }, ")"] }
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            ]
                        },
                        else: null
                    }
                },
                studentName: {
                    $ifNull: [
                        { $arrayElemAt: ["$studentInfo.studentsDetails.studentName", 0] },
                        "$studentInfo.studentName",
                        "$admissionInfo.name",
                        ""
                    ]
                },
                studentClassId: {
                    $ifNull: [
                        "$admissionInfo.class",
                        "$courseInfo.class"
                    ]
                },
                courseName: {
                    $ifNull: [
                        "$inventoryCourseName",
                        "$courseInfo.courseName",
                        "$admissionInfo.boardCourseName",
                        "$boardCourseName",
                        "$admissionInfo.course"
                    ]
                },
                mrDate: {
                    $cond: {
                        if: { $eq: ["$paymentMethod", "CHEQUE"] },
                        then: { $ifNull: ["$clearedOrRejectedDate", "$paidDate"] },
                        else: { $ifNull: ["$paidDate", "$receivedDate", "$createdAt"] }
                    }
                },
                actualReceivedDate: {
                    $cond: {
                        if: { $and: [{ $eq: ["$paymentMethod", "CHEQUE"] }, { $eq: ["$status", "PAID"] }] },
                        then: { $ifNull: ["$clearedOrRejectedDate", "$receivedDate", "$createdAt"] },
                        else: { $ifNull: ["$receivedDate", "$createdAt"] }
                    }
                },
                effectiveDate: {
                    $cond: {
                        if: { $eq: ["$paymentMethod", "CHEQUE"] },
                        then: { $ifNull: ["$clearedOrRejectedDate", "$paidDate"] },
                        else: { $ifNull: ["$paidDate", "$receivedDate", "$createdAt"] }
                    }
                },
                recordedByName: {
                    $ifNull: [
                        { $arrayElemAt: ["$userInfo.name", 0] },
                        "N/A"
                    ]
                },
                studentEmail: {
                    $ifNull: [
                        { $arrayElemAt: ["$studentInfo.studentsDetails.studentEmail", 0] },
                        "$admissionInfo.email"
                    ]
                },
                studentMobile: {
                    $ifNull: [
                        { $arrayElemAt: ["$studentInfo.studentsDetails.mobileNum", 0] },
                        "$admissionInfo.mobile"
                    ]
                },
                studentWhatsapp: {
                    $ifNull: [
                        { $arrayElemAt: ["$studentInfo.studentsDetails.whatsappNumber", 0] },
                        "$admissionInfo.mobile"
                    ]
                },
                studentAddress: {
                    $ifNull: [
                        { $arrayElemAt: ["$studentInfo.studentsDetails.address", 0] },
                        "$admissionInfo.address"
                    ]
                },
                guardianName: {
                    $ifNull: [
                        { $arrayElemAt: ["$studentInfo.guardians.guardianName", 0] },
                        "$admissionInfo.guardianName"
                    ]
                },
                guardianMobile: {
                    $ifNull: [
                        { $arrayElemAt: ["$studentInfo.guardians.guardianMobile", 0] },
                        "$admissionInfo.guardianMobile"
                    ]
                },
            }
        },
        {
            $lookup: {
                from: "studentattendances",
                let: { studentId: "$studentInfo._id" },
                pipeline: [
                    { $match: { $expr: { $eq: ["$studentId", "$$studentId"] } } },
                    {
                        $group: {
                            _id: null,
                            totalClasses: { $sum: 1 },
                            presentCount: { $sum: { $cond: [{ $eq: ["$status", "Present"] }, 1, 0] } },
                            absentCount: { $sum: { $cond: [{ $eq: ["$status", "Absent"] }, 1, 0] } }
                        }
                    }
                ],
                as: "attendanceStats"
            }
        },
        { $unwind: { path: "$attendanceStats", preserveNullAndEmptyArrays: true } },
        {
            $lookup: {
                from: "classes",
                localField: "studentClassId",
                foreignField: "_id",
                as: "classInfo"
            }
        },
        {
            $lookup: {
                from: "departments",
                localField: "courseInfo.department",
                foreignField: "_id",
                as: "courseDepartmentInfo"
            }
        },
        {
            $addFields: {
                studentClass: {
                    $ifNull: [
                        { $arrayElemAt: ["$classInfo.name", 0] },
                        "$admissionInfo.lastClass",
                        { $arrayElemAt: ["$inventoryAllocation.className", 0] },
                        { $arrayElemAt: ["$studentInfo.studentsDetails.lastClass", 0] },
                        "-"
                    ]
                },
                departmentName: {
                    $ifNull: [
                        { $arrayElemAt: ["$departmentInfo.departmentName", 0] },
                        { $arrayElemAt: ["$courseDepartmentInfo.departmentName", 0] },
                        { $arrayElemAt: ["$inventoryAllocation.departmentName", 0] },
                        "-"
                    ]
                }
            }
        },
        finalMatchStage,
        {
            $facet: {
                summary: [
                    {
                        $group: {
                            _id: null,
                            totalCollection: {
                                $sum: {
                                    $cond: [
                                        {
                                            $and: [
                                                { $regexMatch: { input: { $ifNull: ["$effectiveCentre", ""] }, regex: "phsps", options: "i" } },
                                                { $regexMatch: { input: { $ifNull: ["$effectiveCentre", ""] }, regex: "midnapore|midnapur|medinipur", options: "i" } }
                                            ]
                                        },
                                        0,
                                        "$paidAmount"
                                    ]
                                }
                            },
                            transactionCount: {
                                $sum: {
                                    $cond: [
                                        {
                                            $and: [
                                                { $regexMatch: { input: { $ifNull: ["$effectiveCentre", ""] }, regex: "phsps", options: "i" } },
                                                { $regexMatch: { input: { $ifNull: ["$effectiveCentre", ""] }, regex: "midnapore|midnapur|medinipur", options: "i" } }
                                            ]
                                        },
                                        0,
                                        1
                                    ]
                                }
                            }
                        }
                    }
                ],
                paymentMethods: [
                    {
                        $group: {
                            _id: "$paymentMethod",
                            totalAmount: {
                                $sum: {
                                    $cond: [
                                        {
                                            $and: [
                                                { $regexMatch: { input: { $ifNull: ["$effectiveCentre", ""] }, regex: "phsps", options: "i" } },
                                                { $regexMatch: { input: { $ifNull: ["$effectiveCentre", ""] }, regex: "midnapore|midnapur|medinipur", options: "i" } }
                                            ]
                                        },
                                        0,
                                        "$paidAmount"
                                    ]
                                }
                            },
                            count: {
                                $sum: {
                                    $cond: [
                                        {
                                            $and: [
                                                { $regexMatch: { input: { $ifNull: ["$effectiveCentre", ""] }, regex: "phsps", options: "i" } },
                                                { $regexMatch: { input: { $ifNull: ["$effectiveCentre", ""] }, regex: "midnapore|midnapur|medinipur", options: "i" } }
                                            ]
                                        },
                                        0,
                                        1
                                    ]
                                }
                            }
                        }
                    },
                    { $sort: { totalAmount: -1 } }
                ],
                details: [
                    {
                        $project: {
                            _id: 1,
                            createdAt: 1,
                            updatedAt: 1,
                            date: "$mrDate",
                            receivedDate: "$actualReceivedDate",
                            centre: "$effectiveCentre",
                            academicSession: "$admissionInfo.academicSession",
                            admissionNumber: {
                                $ifNull: [
                                    "$admissionInfo.admissionNumber",
                                    "$admissionInfo.rollNo",
                                    { $arrayElemAt: ["$studentInfo.studentsDetails.admissionNo", 0] },
                                    { $arrayElemAt: ["$studentInfo.studentsDetails.rollNo", 0] },
                                    "$studentInfo.uid",
                                    {
                                        $cond: {
                                            if: { $gt: [{ $size: { $ifNull: ["$inventoryAllocation", []] } }, 0] },
                                            then: "EXTERNAL",
                                            else: "-"
                                        }
                                    }
                                ]
                            },
                            studentName: "$studentName",
                            studentClass: "$studentClass",
                            billId: 1,
                            transactionId: 1,
                            courseName: 1,
                            departmentName: "$departmentName",
                            paymentMethod: 1,
                            installmentNumber: 1,
                            status: 1,
                            paidAmount: 1,
                            courseFee: 1,
                            revenueWithoutGst: {
                                $cond: {
                                    if: { $regexMatch: { input: { $ifNull: ["$effectiveCentre", ""] }, regex: "phsps", options: "i" } },
                                    then: "$paidAmount",
                                    else: {
                                        $cond: {
                                            if: { $and: [{ $ne: ["$courseFee", null] }, { $gt: ["$courseFee", 0] }] },
                                            then: "$courseFee",
                                            else: {
                                                $cond: {
                                                    if: { $and: [{ $eq: ["$cgst", 0] }, { $eq: ["$sgst", 0] }] },
                                                    then: "$paidAmount",
                                                    else: { $divide: ["$paidAmount", 1.18] }
                                                }
                                            }
                                        }
                                    }
                                }
                            },
                            remarks: 1,
                            recordedByName: "$recordedByName",
                            studentEmail: 1,
                            studentMobile: 1,
                            studentWhatsapp: 1,
                            studentAddress: 1,
                            guardianName: 1,
                            guardianMobile: 1,
                            totalClasses: { $ifNull: ["$attendanceStats.totalClasses", 0] },
                            presentCount: { $ifNull: ["$attendanceStats.presentCount", 0] },
                            absentCount: { $ifNull: ["$attendanceStats.absentCount", 0] },
                            attendanceStatus: {
                                $cond: [
                                    { $gt: [{ $ifNull: ["$attendanceStats.totalClasses", 0] }, 0] },
                                    "Available",
                                    "Not Taken"
                                ]
                            }
                        }
                    },
                    { $sort: { createdAt: -1, date: -1, billId: -1 } }
                ]
            }
        }
    ];

    // Pipeline for In-Process Cheques: Cheques received within date range that are still PENDING_CLEARANCE
    const inprocessChequePipeline = [
        {
            $match: {
                paymentMethod: "CHEQUE",
                status: "PENDING_CLEARANCE",
                paidAmount: { $gt: 0 }
            }
        },
        {
            $addFields: {
                effectiveDate: {
                    $ifNull: [
                        { $toDate: "$receivedDate" },
                        { $toDate: "$paidDate" },
                        "$createdAt"
                    ]
                }
            }
        },
        {
            $match: {
                effectiveDate: { $gte: startOfDay, $lte: endOfDay }
            }
        },
        {
            $lookup: {
                from: "admissions",
                localField: "admission",
                foreignField: "_id",
                as: "admissionInfoNormal"
            }
        },
        {
            $lookup: {
                from: "boardcourseadmissions",
                localField: "admission",
                foreignField: "_id",
                as: "admissionInfoBoard"
            }
        },
        {
            $lookup: {
                from: "pntsestudents",
                localField: "admission",
                foreignField: "_id",
                as: "admissionInfoPntse"
            }
        },
        {
            $lookup: {
                from: "pmostudents",
                localField: "admission",
                foreignField: "_id",
                as: "admissionInfoPmo"
            }
        },
        {
            $addFields: {
                admissionInfo: {
                    $ifNull: [
                        { $arrayElemAt: ["$admissionInfoNormal", 0] },
                        { $arrayElemAt: ["$admissionInfoBoard", 0] },
                        { $arrayElemAt: ["$admissionInfoPntse", 0] },
                        { $arrayElemAt: ["$admissionInfoPmo", 0] }
                    ]
                }
            }
        },
        { $unwind: { path: "$admissionInfo", preserveNullAndEmptyArrays: true } },
        {
            $lookup: {
                from: "centreschemas",
                localField: "admissionInfo.centre",
                foreignField: "_id",
                as: "pntseCentreInfo"
            }
        },
        {
            $addFields: {
                "admissionInfo.centre": {
                    $cond: {
                        if: { $gt: [{ $size: "$pntseCentreInfo" }, 0] },
                        then: { $arrayElemAt: ["$pntseCentreInfo.centreName", 0] },
                        else: "$admissionInfo.centre"
                    }
                }
            }
        },
        {
            $addFields: {
                effectiveCentre: {
                    $ifNull: ["$centre", "$admissionInfo.centre"]
                }
            }
        },
        {
            $lookup: {
                from: "allocations",
                localField: "billId",
                foreignField: "billNumber",
                as: "inventoryAllocation"
            }
        },
        {
            $lookup: {
                from: "students",
                localField: "admissionInfo.student",
                foreignField: "_id",
                as: "studentInfoNormal"
            }
        },
        {
            $lookup: {
                from: "students",
                localField: "admissionInfo.studentId",
                foreignField: "_id",
                as: "studentInfoBoard"
            }
        },
        {
            $lookup: {
                from: "students",
                localField: "admission",
                foreignField: "_id",
                as: "studentInfoDirect"
            }
        },
        {
            $lookup: {
                from: "students",
                localField: "inventoryAllocation.student",
                foreignField: "_id",
                as: "studentInfoAlloc"
            }
        },
        {
            $addFields: {
                studentInfo: {
                    $ifNull: [
                        { $arrayElemAt: ["$studentInfoNormal", 0] },
                        { $arrayElemAt: ["$studentInfoBoard", 0] },
                        { $arrayElemAt: ["$studentInfoDirect", 0] },
                        { $arrayElemAt: ["$studentInfoAlloc", 0] }
                    ]
                }
            }
        },
        {
            $lookup: {
                from: "admissions",
                localField: "inventoryAllocation.admission",
                foreignField: "_id",
                as: "admissionInfoAlloc"
            }
        },
        {
            $lookup: {
                from: "admissions",
                localField: "studentInfo._id",
                foreignField: "student",
                as: "admissionInfoFromStudent"
            }
        },
        {
            $addFields: {
                admissionInfo: {
                    $ifNull: [
                        "$admissionInfo",
                        { $arrayElemAt: ["$admissionInfoAlloc", 0] },
                        { $arrayElemAt: ["$admissionInfoFromStudent", 0] }
                    ]
                }
            }
        },
        {
            $lookup: {
                from: "courses",
                localField: "admissionInfo.course",
                foreignField: "_id",
                as: "courseInfo"
            }
        },
        {
            $unwind: {
                path: "$courseInfo",
                preserveNullAndEmptyArrays: true
            }
        },
        {
            $lookup: {
                from: "courses",
                localField: "boardCourseName",
                foreignField: "courseName",
                as: "courseByName"
            }
        },
        {
            $addFields: {
                courseInfo: {
                    $ifNull: [
                        "$courseInfo",
                        { $arrayElemAt: ["$courseByName", 0] }
                    ]
                }
            }
        },
        {
            $lookup: {
                from: "users",
                localField: "recordedBy",
                foreignField: "_id",
                as: "userInfo"
            }
        },
        {
            $lookup: {
                from: "departments",
                localField: "admissionInfo.department",
                foreignField: "_id",
                as: "departmentInfo"
            }
        },
        {
            $lookup: {
                from: "departments",
                localField: "courseInfo.department",
                foreignField: "_id",
                as: "courseDepartmentInfo"
            }
        },
        {
            $addFields: {
                studentName: {
                    $ifNull: [
                        { $arrayElemAt: ["$studentInfo.studentsDetails.studentName", 0] },
                        "$studentInfo.studentName",
                        "$admissionInfo.name",
                        ""
                    ]
                },
                courseName: {
                    $ifNull: [
                        "$courseInfo.courseName",
                        "$admissionInfo.boardCourseName",
                        "$boardCourseName",
                        "$admissionInfo.course"
                    ]
                },
                departmentName: {
                    $ifNull: [
                        { $arrayElemAt: ["$departmentInfo.departmentName", 0] },
                        { $arrayElemAt: ["$courseDepartmentInfo.departmentName", 0] },
                        { $arrayElemAt: ["$inventoryAllocation.departmentName", 0] },
                        "-"
                    ]
                },
                recordedByName: {
                    $ifNull: [
                        { $arrayElemAt: ["$userInfo.name", 0] },
                        "N/A"
                    ]
                }
            }
        },
        finalMatchStage,
        {
            $facet: {
                byCentre: [
                    {
                        $group: {
                            _id: "$effectiveCentre",
                            totalInprocess: { $sum: "$paidAmount" },
                            totalInprocessBase: {
                                $sum: {
                                    $cond: [
                                        { $regexMatch: { input: { $ifNull: ["$effectiveCentre", ""] }, regex: "phsps", options: "i" } },
                                        "$paidAmount",
                                        {
                                            $cond: [
                                                { $gt: ["$courseFee", 0] },
                                                "$courseFee",
                                                { $divide: ["$paidAmount", 1.18] }
                                            ]
                                        }
                                    ]
                                }
                            },
                            count: { $sum: 1 }
                        }
                    }
                ],
                details: [
                    {
                        $project: {
                            _id: 1,
                            createdAt: 1,
                            updatedAt: 1,
                            date: "$effectiveDate",
                            receivedDate: "$effectiveDate",
                            centre: "$effectiveCentre",
                            academicSession: "$admissionInfo.academicSession",
                            admissionNumber: {
                                $ifNull: [
                                    "$admissionInfo.admissionNumber",
                                    "$admissionInfo.rollNo",
                                    { $arrayElemAt: ["$studentInfo.studentsDetails.admissionNo", 0] },
                                    { $arrayElemAt: ["$studentInfo.studentsDetails.rollNo", 0] },
                                    "$studentInfo.uid",
                                    {
                                        $cond: {
                                            if: { $gt: [{ $size: { $ifNull: ["$inventoryAllocation", []] } }, 0] },
                                            then: "EXTERNAL",
                                            else: "-"
                                        }
                                    }
                                ]
                            },
                            studentName: "$studentName",
                            billId: { $ifNull: ["$billId", "-"] },
                            transactionId: 1,
                            courseName: 1,
                            departmentName: 1,
                            paymentMethod: "CHEQUE",
                            installmentNumber: 1,
                            status: "$status",
                            paidAmount: 1,
                            revenueWithoutGst: {
                                $cond: [
                                    { $regexMatch: { input: { $ifNull: ["$effectiveCentre", ""] }, regex: "phsps", options: "i" } },
                                    "$paidAmount",
                                    {
                                        $cond: [
                                            { $gt: ["$courseFee", 0] },
                                            "$courseFee",
                                            { $divide: ["$paidAmount", 1.18] }
                                        ]
                                    }
                                ]
                            },
                            remarks: 1,
                            recordedByName: "$recordedByName",
                            isChequeInprocess: { $literal: true }
                        }
                    },
                    { $sort: { date: -1, createdAt: -1 } }
                ]
            }
        }
    ];

    const [reportData, inprocessData] = await Promise.all([
        Payment.aggregate(paymentReportPipeline),
        Payment.aggregate(inprocessChequePipeline)
    ]);

    const summary = reportData[0]?.summary?.[0] || { totalCollection: 0, transactionCount: 0 };
    const paymentMethods = reportData[0]?.paymentMethods || [];
    const details = (reportData[0]?.details || []).map(d => ({
        ...d,
        centre: resolveCanonicalCentre(d.centre)
    }));

    const inprocessCheques = {};
    const inprocessChequesBase = {};
    let inprocessChequeTotal = 0;
    let inprocessChequeTotalBase = 0;
    (inprocessData[0]?.byCentre || []).forEach(item => {
        if (item._id) {
            const canonicalName = resolveCanonicalCentre(item._id);
            inprocessCheques[canonicalName] = (inprocessCheques[canonicalName] || 0) + (item.totalInprocess || 0);
            inprocessChequesBase[canonicalName] = (inprocessChequesBase[canonicalName] || 0) + (item.totalInprocessBase || 0);
            const isMidnapore = /phsps/i.test(canonicalName) && /midnapore|midnapur|medinipur/i.test(canonicalName);
            if (!isMidnapore) {
                inprocessChequeTotal += (item.totalInprocess || 0);
                inprocessChequeTotalBase += (item.totalInprocessBase || 0);
            }
        }
    });
    const inprocessChequeDetails = (inprocessData[0]?.details || []).map(d => ({
        ...d,
        centre: resolveCanonicalCentre(d.centre)
    }));

    // Calculate centre daily targets based strictly on user-entered targets for the month in IST
    const [year, monthNum, selectedDayNum] = selectedDateStr.split('-').map(Number);
    const monthIndex = monthNum - 1;
    const daysInMonth = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();

    const mm = String(monthNum).padStart(2, '0');
    const lastDayStr = String(daysInMonth).padStart(2, '0');
    const startOfMonth = new Date(`${year}-${mm}-01T00:00:00+05:30`);
    const endOfMonth = new Date(`${year}-${mm}-${lastDayStr}T23:59:59.999+05:30`);

    // Fetch user-entered DailyTarget records for this month
    const monthCustomTargets = await DailyTarget.find({
        date: { $gte: startOfMonth, $lte: endOfMonth }
    }).sort({ date: -1 }).populate({ path: "centre", select: "centreName", model: "CentreSchema" });

    const getDayOfMonthIST = (d) => {
        if (!d) return 1;
        const dateObj = typeof d === "string" ? new Date(d) : d;
        const istStr = dateObj.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
        return Number(istStr.split("-")[2]);
    };

    // Build lookup for user-entered daily targets
    // Keyed by centre ID and centre name (uppercase), then by day number (1..31)
    const customTargetsByCentre = {};
    (monthCustomTargets || []).forEach(dt => {
        const cId = dt.centre?._id?.toString() || dt.centre?.toString();
        const cName = normalizeCentreName(dt.centre?.centreName);
        const dayNum = getDayOfMonthIST(dt.date);
        const amt = Number(dt.targetAmount);
        if (!isNaN(amt)) {
            if (cId) {
                if (!customTargetsByCentre[cId]) customTargetsByCentre[cId] = {};
                customTargetsByCentre[cId][dayNum] = amt;
            }
            if (cName) {
                if (!customTargetsByCentre[cName]) customTargetsByCentre[cName] = {};
                customTargetsByCentre[cName][dayNum] = amt;
            }
        }
    });

    const achievementMap = {};
    const dailyRaw = await getDailyAchievedForMonth(startOfMonth, endOfMonth);
    dailyRaw.forEach(d => {
        const cName = normalizeCentreName(d._id.centre);
        const dayNum = d._id.day;
        if (cName) {
            if (!achievementMap[cName]) achievementMap[cName] = {};
            achievementMap[cName][dayNum] = (achievementMap[cName][dayNum] || 0) + (d.totalExclGST || 0);
        }
    });

    const fixedWeeks = buildFixedWeeks(year, monthIndex);

    // Current IST date to check which weeks are completed
    const now = new Date();
    const nowISTStr = now.toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
    const [curYear, curMonth, curDay] = nowISTStr.split('-').map(Number);

    const isMonthInPast = year < curYear || (year === curYear && monthNum < curMonth);
    const isCurrentMonth = year === curYear && monthNum === curMonth;

    const isWeekFinished = (week) => {
        if (isMonthInPast) return true;
        if (isCurrentMonth) {
            return week.endDay < curDay;
        }
        return false;
    };

    // Core calculation engine for a centre's full month targets given its base target function and daily achievements
    const computeEngine = (getBaseTarget, dayMap) => {
        const daysResult = {};
        let carryoverAdjustment = 0;

        for (const week of fixedWeeks) {
            const weekTotalBase = week.days.reduce((sum, d) => sum + getBaseTarget(d.day), 0);
            const daysCount = week.actualDays;

            // Distribute weekly carryover adjustment (shortfall or surplus) across week days
            const weekDaysData = week.days.map(dObj => {
                const manualBase = getBaseTarget(dObj.day);
                let dailyAdjustment = 0;

                if (carryoverAdjustment > 0) {
                    dailyAdjustment = daysCount > 0 ? (carryoverAdjustment / daysCount) : 0;
                } else if (carryoverAdjustment < 0) {
                    dailyAdjustment = weekTotalBase > 0
                        ? (carryoverAdjustment * (manualBase / weekTotalBase))
                        : (daysCount > 0 ? (carryoverAdjustment / daysCount) : 0);
                }

                let effectiveBase;
                if (carryoverAdjustment < 0 && manualBase > 0) {
                    const minFloor = Math.round(manualBase * 0.25);
                    effectiveBase = Math.max(minFloor, manualBase + dailyAdjustment);
                } else {
                    effectiveBase = Math.max(0, manualBase + dailyAdjustment);
                }

                const achieved = dayMap[dObj.day] || 0;
                return {
                    day: dObj.day,
                    dayName: dObj.dayName,
                    isWeekend: dObj.isWeekend,
                    manualBase,
                    effectiveBase,
                    dailyAdj: dailyAdjustment,
                    achieved
                };
            });

            // Sequential day-to-day rolling shortfall/surplus within this week
            let runningShortfall = 0;

            for (const d of weekDaysData) {
                const rawTarget = d.effectiveBase + runningShortfall;
                let finalTarget;
                if (rawTarget < d.manualBase && d.manualBase > 0) {
                    const minFloor = Math.round(d.manualBase * 0.25);
                    finalTarget = Math.round(Math.max(minFloor, rawTarget));
                } else {
                    finalTarget = Math.round(Math.max(0, rawTarget));
                }

                let shortfallAdded = 0;
                if (finalTarget > d.manualBase) {
                    shortfallAdded = Math.round(finalTarget - d.manualBase);
                } else if (finalTarget < d.manualBase) {
                    shortfallAdded = Math.round(finalTarget - d.manualBase);
                }

                daysResult[d.day] = {
                    finalTarget,
                    baseTarget: Math.round(d.manualBase),
                    effectiveBaseTarget: Math.round(d.effectiveBase),
                    shortfallAdded,
                    isWeekend: d.isWeekend,
                    dayName: d.dayName
                };

                const isDayPastOrToday = isMonthInPast || (isCurrentMonth && d.day <= curDay);
                if (isDayPastOrToday) {
                    runningShortfall = rawTarget - d.achieved;
                }
            }

            // Cumulative carryover across weeks (weekTotalTarget - weekTotalAchieved)
            const weekTotalTarget = weekDaysData.reduce((sum, d) => sum + d.effectiveBase, 0);
            const weekTotalAchieved = weekDaysData.reduce((sum, d) => sum + d.achieved, 0);

            if (isWeekFinished(week)) {
                carryoverAdjustment = weekTotalTarget - weekTotalAchieved;
            } else {
                carryoverAdjustment = 0;
            }
        }

        return daysResult;
    };

    // Computes full month's daily targets for a centre, rolling weekly shortfall into the next week's daily targets
    const computeCentreTargetsForMonth = (centreDoc) => {
        const cId = centreDoc._id?.toString();
        const cName = centreDoc.centreName?.trim() || "";
        const cNameUpper = normalizeCentreName(cName);
        const dayMap = achievementMap[cNameUpper] || {};

        const getManualBaseTarget = (d) => {
            return customTargetsByCentre[cId]?.[d] ?? customTargetsByCentre[cNameUpper]?.[d] ?? 0;
        };

        // Shyambazar centre targets are zeroed out
        if (/shyam/i.test(cName)) {
            const zeroDaysResult = {};
            for (const week of fixedWeeks) {
                for (const d of week.days) {
                    zeroDaysResult[d.day] = {
                        finalTarget: 0,
                        baseTarget: 0,
                        effectiveBaseTarget: 0,
                        shortfallAdded: 0,
                        isWeekend: d.isWeekend,
                        dayName: d.dayName
                    };
                }
            }
            return zeroDaysResult;
        }

        // Dumdum incorporates Shyambazar's targets and dynamic adjustments (shortfall & surplus amounts)
        if (/dumdum/i.test(cName)) {
            const shyamMap = achievementMap["SHYAMBAZAR"] || {};
            // Dumdum 80% base target share, Shyambazar 20% base target share
            const dBase = (d) => Math.round(getManualBaseTarget(d) * 0.8);
            const sBase = (d) => getManualBaseTarget(d) - dBase(d);

            const dResult = computeEngine(dBase, dayMap);
            const sResult = computeEngine(sBase, shyamMap);

            const mergedResult = {};
            for (const week of fixedWeeks) {
                for (const d of week.days) {
                    const dr = dResult[d.day] || { finalTarget: 0, baseTarget: 0, effectiveBaseTarget: 0, shortfallAdded: 0 };
                    const sr = sResult[d.day] || { finalTarget: 0, baseTarget: 0, effectiveBaseTarget: 0, shortfallAdded: 0 };
                    const totalBase = getManualBaseTarget(d.day);
                    const totalAdj = dr.shortfallAdded + sr.shortfallAdded;
                    mergedResult[d.day] = {
                        finalTarget: dr.finalTarget + sr.finalTarget,
                        baseTarget: totalBase,
                        effectiveBaseTarget: dr.effectiveBaseTarget + sr.effectiveBaseTarget,
                        shortfallAdded: totalAdj,
                        isWeekend: d.isWeekend,
                        dayName: d.dayName
                    };
                }
            }
            return mergedResult;
        }

        return computeEngine(getManualBaseTarget, dayMap);
    };

    const centreTargets = {};
    const centreTargetMeta = {};

    const isDateRange = startDate && endDate && cleanDateStr(startDate) !== cleanDateStr(endDate);

    if (isDateRange) {
        // Accumulate targets across the date range for each centre (timezone invariant)
        const sStr = cleanDateStr(startDate);
        const eStr = cleanDateStr(endDate);
        const [sYear, sMonth, sDay] = sStr.split('-').map(Number);
        const [eYear, eMonth, eDay] = eStr.split('-').map(Number);

        const daysInRange = [];
        let cur = new Date(Date.UTC(sYear, sMonth - 1, sDay));
        const endAnchor = new Date(Date.UTC(eYear, eMonth - 1, eDay));
        while (cur <= endAnchor) {
            if (cur.getUTCMonth() === monthIndex && cur.getUTCFullYear() === year) {
                daysInRange.push(cur.getUTCDate());
            }
            cur.setUTCDate(cur.getUTCDate() + 1);
        }

        allCentres.forEach(c => {
            if (!c.centreName) return;
            const name = c.centreName;
            if (centreIds || (!/franchise/i.test(name) && !/phsps/i.test(name) && !/rkm/i.test(name))) {
                const daysMap = computeCentreTargetsForMonth(c);
                let rangeSum = 0;
                let rangeBaseSum = 0;
                daysInRange.forEach(dNum => {
                    const res = daysMap[dNum];
                    if (res) {
                        rangeSum += (res.effectiveBaseTarget !== undefined ? res.effectiveBaseTarget : res.baseTarget);
                        rangeBaseSum += res.baseTarget;
                    }
                });
                const rangeShortfallAdded = rangeSum - rangeBaseSum;
                centreTargets[name] = rangeSum;
                centreTargetMeta[name] = {
                    finalTarget: rangeSum,
                    baseTarget: rangeBaseSum,
                    shortfallAdded: rangeShortfallAdded,
                    isWeekend: false,
                    isRange: true
                };
            }
        });
    } else {
        // Single day target calculation (primary view for Today, Yesterday, or single date)
        allCentres.forEach(c => {
            if (!c.centreName) return;
            const name = c.centreName;
            if (centreIds || (!/franchise/i.test(name) && !/phsps/i.test(name) && !/rkm/i.test(name))) {
                const daysMap = computeCentreTargetsForMonth(c);
                const res = daysMap[selectedDayNum] || {
                    finalTarget: 0,
                    baseTarget: 0,
                    effectiveBaseTarget: 0,
                    shortfallAdded: 0,
                    isWeekend: false,
                    dayName: ""
                };
                centreTargets[name] = res.finalTarget;
                centreTargetMeta[name] = res;
            }
        });
    }

    // Fetch all zones with populated centres
    const zones = await Zone.find({ isActive: true }).populate("centres", "centreName").lean();

    // Fetch all users with role 'zonalManager'
    const zonalManagers = await User.find({ role: { $regex: /zonalManager/i } }).select("name centres").lean();

    return {
        date: selectedDateStr,
        totalCollection: summary.totalCollection || 0,
        transactionCount: summary.transactionCount || 0,
        paymentMethods,
        details,
        centreTargets,
        centreTargetMeta,
        zones,
        zonalManagers,
        inprocessCheques,
        inprocessChequesBase,
        inprocessChequeTotal,
        inprocessChequeTotalBase,
        inprocessChequeDetails
    };
};

