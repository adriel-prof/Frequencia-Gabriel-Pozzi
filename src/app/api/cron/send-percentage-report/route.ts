import { NextResponse } from 'next/server';
import { adminDb } from '@/lib/firebaseAdmin';
import { isWeekend } from '@/lib/calendarUtils';
import nodemailer from 'nodemailer';

export const dynamic = 'force-dynamic';

function getTodaySP(): string {
    return new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Sao_Paulo",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).format(new Date());
}

export async function GET(request: Request) {
    try {
        const today = getTodaySP();

        // Verifica se o cron de e-mail está pausado (ex: férias/recesso) ou se hoje não é dia letivo
        const [cronSettingsSnap, blockedDateSnap] = await Promise.all([
            adminDb.collection("settings").doc("email_cron").get(),
            adminDb.collection("blocked_dates").doc(today).get()
        ]);

        const cronSettings = cronSettingsSnap.exists ? cronSettingsSnap.data() : null;
        if (cronSettings?.paused === true) {
            const reason = cronSettings.reason || "Período de férias/recesso escolar";
            console.log(`Cron de e-mail de porcentagem pausado (${reason}). Nenhum e-mail enviado.`);
            return NextResponse.json({
                paused: true,
                message: `Envio automático de e-mails pausado: ${reason}.`,
                resumeDate: cronSettings.resumeDate || null
            }, { status: 200 });
        }

        const { searchParams } = new URL(request.url);
        const targetEmail = searchParams.get('email');

        if (!targetEmail) {
            if (isWeekend(today)) {
                console.log(`Cron de porcentagem pulado: ${today} é fim de semana.`);
                return NextResponse.json({ skipped: true, message: 'Fim de semana. E-mail não enviado.' }, { status: 200 });
            }
            if (blockedDateSnap.exists) {
                const blockReason = blockedDateSnap.data()?.reason || "Data bloqueada no calendário";
                console.log(`Cron de porcentagem pulado: ${today} bloqueado (${blockReason}).`);
                return NextResponse.json({ skipped: true, message: `Data bloqueada (${blockReason}). E-mail não enviado.` }, { status: 200 });
            }
        }

        // 1. Buscar todos os alunos, chamadas de hoje e dispensas médicas ativas (USANDO ADMIN SDK)
        const attendanceRef = adminDb.collection("attendance");
        const [studentsSnap, todaySnap, dispSnap] = await Promise.all([
            adminDb.collection("students").get(),
            attendanceRef.where("date", "==", today).get(),
            adminDb.collection("medical_dispensations").where("endDate", ">=", today).get()
        ]);

        const studentsPerClass: Record<string, number> = {};
        const normalizeClassName = (name: string) => name ? name.trim().toUpperCase().replace(/°/g, 'º') : "";

        type ActiveStudentInfo = { firestoreId: string; name: string; class: string };
        const activeById = new Map<string, ActiveStudentInfo>();
        const activeByName = new Map<string, ActiveStudentInfo>();

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        studentsSnap.docs.forEach((doc: any) => {
            const sData = doc.data();
            if (sData.status === "TR") return;
            const cls = normalizeClassName(sData.class);
            studentsPerClass[cls] = (studentsPerClass[cls] || 0) + 1;
            const info: ActiveStudentInfo = {
                firestoreId: doc.id,
                name: sData.name || "",
                class: cls
            };
            activeById.set(doc.id, info);
            if (info.name) {
                activeByName.set(info.name.trim().toUpperCase(), info);
            }
        });

        const dispensedIds = new Set<string>();
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        dispSnap.docs.forEach((d: any) => {
            const dData = d.data();
            const dates: string[] = Array.isArray(dData.dates) ? dData.dates : [];
            if (dates.includes(today)) {
                dispensedIds.add(dData.studentFirestoreId || d.id);
            }
        });
        
        // Agregadores específicos de HOJE
        const todayPresentPerClass: Record<string, number> = {};
        const todayEvaluatedPerClass: Record<string, number> = {};
        const completedClassesToday = new Set<string>();

        // Agregadores do Ano (Acumulado)
        const yearPresencePerClass: Record<string, number> = {};
        const yearTotalPerClass: Record<string, number> = {};

        // 2.1 Processar dados de HOJE (ignorando alunos TR, excluídos ou transferidos, e tratando D como abonado)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        todaySnap.docs.forEach((doc: any) => {
            const data = doc.data();
            const clsNorm = normalizeClassName(data.studentClass);
            completedClassesToday.add(clsNorm);

            let fId = data.studentFirestoreId;
            if (!fId && typeof doc.id === "string") {
                const match = doc.id.match(/^att_(.+?)_\d{8}$/);
                if (match) fId = match[1];
            }

            const activeStudent = fId
                ? activeById.get(fId)
                : activeByName.get((data.studentName || "").trim().toUpperCase());

            if (!activeStudent || activeStudent.class !== clsNorm) return;

            const effectiveStatus = dispensedIds.has(activeStudent.firestoreId) ? "D" : data.status;
            if (effectiveStatus === "TR") return;

            if (effectiveStatus === "P" || effectiveStatus === "A" || effectiveStatus === "D") {
                todayPresentPerClass[clsNorm] = (todayPresentPerClass[clsNorm] || 0) + 1;
                todayEvaluatedPerClass[clsNorm] = (todayEvaluatedPerClass[clsNorm] || 0) + 1;
            } else if (effectiveStatus === "F") {
                todayEvaluatedPerClass[clsNorm] = (todayEvaluatedPerClass[clsNorm] || 0) + 1;
            }
        });

        // 2.2 Para cada turma, buscar o acumulado a partir da coleção de agregação student_stats
        const sortedClasses = Object.keys(studentsPerClass).sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
        
        for (const cls of sortedClasses) {
            const statsSnap = await adminDb.collection("student_stats")
                .where("studentClass", "==", cls)
                .get();

            let totalClassDays = 0;
            let totalClassPresences = 0;

            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            statsSnap.docs.forEach((doc: any) => {
                const data = doc.data();
                const fId = data.studentFirestoreId || doc.id;
                const activeStudent = activeById.get(fId);
                // Ignora estatísticas de alunos TR, excluídos ou transferidos de turma
                if (!activeStudent || activeStudent.class !== cls) return;

                const presences = Number(data.presences || 0);
                const absences = Number(data.absences || 0);
                const dispensed = Number(data.dispensed || 0);
                const evalDays = (presences + absences) > 0
                    ? (presences + absences)
                    : Math.max(0, Number(data.totalDays || 0) - dispensed);

                totalClassDays += evalDays;
                totalClassPresences += Math.max(0, evalDays - absences);
            });

            yearTotalPerClass[cls] = totalClassDays;
            yearPresencePerClass[cls] = totalClassPresences;
        }

        const missingClasses = sortedClasses.filter(cls => !completedClassesToday.has(cls));
        const isForce = searchParams.get('force') === 'true';
        const loggedUserEmail = searchParams.get('loggedUserEmail');

        if (missingClasses.length > 0 && !isForce && !targetEmail) {
            console.log(`E-mail de porcentagem pulado. Turmas pendentes: ${missingClasses.join(', ')}`);
            return NextResponse.json({ message: 'Existem turmas pendentes. E-mail não enviado ainda.' }, { status: 200 });
        }

        // 3. Buscar admins para destinatários
        const adminEmails: string[] = [];

        if (targetEmail) {
            adminEmails.push(targetEmail);
        } else {
            const rolesSnapshot = await adminDb.collection("roles").where("role", "==", "admin").get();
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            rolesSnapshot.docs.forEach((d: any) => {
                const email = d.data().email;
                if (email && !adminEmails.includes(email)) adminEmails.push(email);
            });

            const rootAdmin = process.env.NEXT_PUBLIC_ADMIN_EMAIL;
            if (rootAdmin && !adminEmails.includes(rootAdmin)) adminEmails.push(rootAdmin);
        }

        if (loggedUserEmail && !adminEmails.includes(loggedUserEmail)) {
            adminEmails.push(loggedUserEmail);
        }

        if (adminEmails.length === 0) {
            return NextResponse.json({ error: 'Nenhum administrador encontrado.' }, { status: 400 });
        }

        // 4. Montar o Relatório
        const dateBR = new Date().toLocaleDateString("pt-BR");

        let tableRows = "";
        sortedClasses.forEach(cls => {
            const totalStudents = studentsPerClass[cls];
            const presentToday = todayPresentPerClass[cls] || 0;
            const evaluatedToday = todayEvaluatedPerClass[cls] || totalStudents;
            const isCompletedToday = completedClassesToday.has(cls);

            // Porcentagem de HOJE
            let todayPercentage = 0;
            if (isCompletedToday && evaluatedToday > 0) {
                todayPercentage = Math.round((presentToday / evaluatedToday) * 100);
            }

            // Porcentagem ACUMULADA (Ano)
            const yearPresence = yearPresencePerClass[cls] || 0;
            const yearTotal = yearTotalPerClass[cls] || 0;
            let yearPercentage = 0;
            if (yearTotal > 0) {
                yearPercentage = Math.round((yearPresence / yearTotal) * 100);
            }

            const statusColor = !isCompletedToday ? "#9ca3af" : (todayPercentage >= 90 ? "#16a34a" : (todayPercentage >= 85 ? "#ca8a04" : "#dc2626"));
            const todayStatusText = !isCompletedToday ? "Pendente" : `${todayPercentage}%`;

            tableRows += `
                <tr style="border-bottom: 1px solid #f3f4f6;">
                    <td style="padding: 12px; font-weight: bold; color: #111827;">Turma ${cls}</td>
                    <td style="padding: 12px; text-align: center; color: #4b5563;">${totalStudents}</td>
                    <td style="padding: 12px; text-align: center;">
                        <span style="background-color: ${statusColor}15; color: ${statusColor}; padding: 4px 8px; border-radius: 6px; font-weight: bold; font-size: 13px;">
                            ${todayStatusText}
                        </span>
                    </td>
                    <td style="padding: 12px; text-align: center; font-weight: bold; color: #1e293b;">
                        ${yearPercentage}%
                    </td>
                </tr>
            `;
        });

        const htmlContent = `
            <div style="font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif; color: #374151; max-width: 650px; margin: 20px auto; border: 1px solid #e5e7eb; border-radius: 16px; overflow: hidden; box-shadow: 0 10px 15px -3px rgba(0, 0, 0, 0.1);">
                <div style="background-color: #1e293b; padding: 30px 20px; text-align: center;">
                    <h2 style="color: #ffffff; margin: 0; font-size: 22px; letter-spacing: -0.025em;">📊 Indicadores Consolidados de Frequência</h2>
                    <p style="color: #94a3b8; margin: 8px 0 0 0; font-size: 14px;">Relatório de <strong>${dateBR}</strong></p>
                </div>
                <div style="padding: 24px;">
                    <p style="margin-bottom: 20px; font-size: 15px; line-height: 1.6;">
                        Prezada Direção, segue o comparativo de frequência diária e o <strong>acumulado anual (desde 06/04)</strong> por turma:
                    </p>
                    <table style="width: 100%; border-collapse: collapse; font-size: 14px;">
                        <thead>
                            <tr style="background-color: #f8fafc; text-align: center; color: #64748b; font-weight: bold; font-size: 12px; text-transform: uppercase;">
                                <th style="padding: 12px; text-align: left;">Turma</th>
                                <th style="padding: 12px;">Total Alunos</th>
                                <th style="padding: 12px;">Hoje</th>
                                <th style="padding: 12px;">Acumulado Ano</th>
                            </tr>
                        </thead>
                        <tbody>
                            ${tableRows}
                        </tbody>
                    </table>
                    <div style="margin-top: 24px; padding: 12px; background-color: #f0f9ff; border: 1px solid #bae6fd; border-radius: 8px; font-size: 13px; color: #0369a1;">
                        <strong>Informação:</strong> O cálculo acumulado considera todos os registros de presença realizados desde o início do período letivo (06/04/2026).
                    </div>
                </div>
                <div style="background-color: #f9fafb; padding: 16px; text-align: center; border-top: 1px solid #f1f5f9; font-size: 11px; color: #94a3b8;">
                    Relatório Automático do Sistema de Chamada Escolar.
                </div>
            </div>
        `;

        // 5. Configurar Nodemailer com validação
        const emailUser = process.env.EMAIL_USER;
        const emailPass = process.env.EMAIL_PASS;
        const emailHost = process.env.EMAIL_HOST || "smtp.gmail.com";
        const emailPort = Number(process.env.EMAIL_PORT) || 465;

        if (!emailUser || !emailPass) {
            console.error("ERRO: EMAIL_USER ou EMAIL_PASS não configurados.");
            return NextResponse.json({ error: 'Configuração de e-mail incompleta.' }, { status: 500 });
        }

        const transporter = nodemailer.createTransport({
            host: emailHost,
            port: emailPort,
            secure: emailPort === 465,
            auth: {
                user: emailUser,
                pass: emailPass,
            },
            connectionTimeout: 10000,
            greetingTimeout: 10000,
        });

        console.log(`Enviando indicadores de frequência para: ${adminEmails.join(', ')}`);
        await transporter.sendMail({
            from: `"Indicadores EE Gabriel Pozzi" <${emailUser}>`,
            to: adminEmails.join(', '),
            subject: `📊 Indicadores de Frequência Consolidada (${dateBR})`,
            html: htmlContent
        });

        return NextResponse.json({
            message: 'Relatório de porcentagem enviado com sucesso!',
            totalClasses: sortedClasses.length,
            recipients: adminEmails.length
        });
    } catch (error) {
        console.error("ERRO no relatório de porcentagem:", error);
        return NextResponse.json({ error: String(error) }, { status: 500 });
    }
}
