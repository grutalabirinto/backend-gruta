// server.js
// MODO PRODUÇÃO - Sem Autenticação de Webhook (mais simples)

const express = require('express');
const cors = require('cors');
const axios = require('axios');
require('dotenv').config();
const fs = require('fs');
const nodemailer = require('nodemailer');
// const basicAuth = require('express-basic-auth'); // <-- REMOVIDO, não precisamos mais

const app = express();
const port = 4000;

app.use(cors());

// Constantes
const PAGBANK_BEARER_TOKEN = process.env.PAGBANK_BEARER_TOKEN;
const PAGBANK_API_URL = 'https://api.pagseguro.com/orders';

// REMOVEMOS AS CREDENCIAIS DE WEBHOOK, NÃO SÃO NECESSÁRIAS COM ESTE TOKEN

// ==================================================================
// LISTA DE PREÇOS SEGURA (Back-end)
// ==================================================================
const priceList = {
    'v_inteira': 15000, // R$ 150,00 em centavos
    'v_meia': 7500,     // R$ 75,00 em centavos
};
// ... (O resto do código de cupons, nodemailer, logToFile, e sendEmail continua o mesmo) ...
// ==================================================================
// Configuração do Nodemailer (E-mail)
// ==================================================================
const transporter = nodemailer.createTransport({
    host: process.env.EMAIL_HOST,
    port: process.env.EMAIL_PORT,
    secure: true, 
    auth: {
        user: process.env.EMAIL_USER,
        pass: process.env.EMAIL_PASS, 
    },
});

// ==================================================================
// Funções Auxiliares
// ==================================================================

// Função para salvar logs (para o PagBank)
function logToFile(content) {
  const logHeader = `\n[--- Log em ${new Date().toISOString()} ---]\n`;
  fs.appendFile('pagbank_production_log.txt', logHeader + content + '\n', (err) => {
    if (err) console.error('Falha ao salvar log no arquivo:', err);
  });
}

// Função para enviar e-mails
async function sendEmail(to, subject, html) {
    try {
        await transporter.sendMail({
            from: `"Gruta Labirinto" <${process.env.EMAIL_USER}>`,
            to: to, subject: subject, html: html,
        });
        console.log(`[E-MAIL] E-mail enviado com sucesso para: ${to}`);
    } catch (error) {
        console.error(`[E-MAIL ERRO] Falha ao enviar e-mail para: ${to}`, error);
    }
}
// ==================================================================
// ROTA PRINCIPAL: /api/criar-pedido
// ==================================================================
app.post('/api/criar-pedido', express.json(), async (req, res) => {
    console.log('\n--- NOVO PEDIDO RECEBIDO ---');
    
    const orderReferenceId = `VOUCHER_${new Date().getTime()}`;
    let orderPayload; 
    let customerEmail = ''; 
    let customerName = '';

    try {
        const { paymentMethod, customer, items, couponCode, paymentData } = req.body;
        customerEmail = customer.email;
        customerName = customer.name; // Salva o nome para o e-mail

        // 1. Validar e Calcular o Valor Total
        let subtotal = 0;
        const processedItems = items.map(item => {
            const priceInCents = priceList[item.reference_id];
            if (!priceInCents) throw new Error(`Item inválido: ${item.reference_id}`);
            subtotal += priceInCents * item.quantity;
            return {
                reference_id: item.reference_id,
                name: item.name,
                quantity: item.quantity,
                unit_amount: priceInCents,
            };
        });

        // 2. Calcular Desconto
        let totalAmount = subtotal;
        const coupon = couponList[couponCode];
        if (coupon) {
            if (coupon.type === 'percent') totalAmount -= Math.round(subtotal * coupon.value);
            else if (coupon.type === 'fixed') totalAmount -= coupon.value;
        }
        totalAmount = Math.max(0, totalAmount); 

        console.log(`[CÁLCULO] Total Final: R$ ${(totalAmount / 100).toFixed(2)}`);

        // 3. Montar o Objeto do Pedido
        const whatsappCompleto = customer.whatsapp ? customer.whatsapp.replace(/\D/g, '') : '11999999999';
        const ddd = whatsappCompleto.substring(0, 2) || '11';
        const numero = whatsappCompleto.substring(2) || '999999999';

        orderPayload = {
            reference_id: orderReferenceId,
            customer: {
                name: customer.name,
                email: customer.email,
                tax_id: customer.tax_id.replace(/\D/g, ''),
                phones: [{ country: "55", area: ddd, number: numero, type: "MOBILE" }]
            },
            items: processedItems,
            // ATENÇÃO: Nós ainda informamos a URL do webhook aqui
            notification_urls: ["https://grutadolabirinto.com.br/api/webhook-pagbank"]
        };

        // 4. Adicionar dados específicos (Cartão ou PIX)
        if (paymentMethod === 'CREDIT_CARD') {
            console.log("[INFO] Montando pedido para Cartão de Crédito...");
            orderPayload.shipping = { address: { street: "Avenida Brasil", number: "1000", complement: "Centro", locality: "São Paulo", city: "São Paulo", region_code: "SP", country: "BRA", postal_code: "01000000" } };
            orderPayload.charges = [{
                reference_id: "charge_ref_1",
                amount: { value: totalAmount, currency: "BRL" },
                payment_method: {
                    type: 'CREDIT_CARD',
                    capture: true,
                    card: { encrypted: paymentData.encryptedCard, holder: { name: customer.name } },
                    installments: paymentData.installments
                }
            }];
        
        } else if (paymentMethod === 'PIX') {
            console.log("[INFO] Montando pedido para PIX...");
            const expirationDate = new Date();
            expirationDate.setMinutes(expirationDate.getMinutes() + 30);
            orderPayload.qr_codes = [{
                amount: { value: totalAmount },
                expiration_date: expirationDate.toISOString(),
            }];
        }

        console.log(`[ENVIO] Enviando pedido (Método: ${paymentMethod}) para o PagBank...`);
        logToFile(`PAYLOAD DE ENVIO (Pedido: ${orderReferenceId}):\n${JSON.stringify(orderPayload, null, 2)}`);

        // Passo 6: Enviar Pedido para o PagBank
        const pagbankResponse = await axios.post(
            PAGBANK_API_URL, // <-- URL DE PRODUÇÃO
            orderPayload,
            { headers: { 'Authorization': `Bearer ${PAGBANK_BEARER_TOKEN}` } }
        );

        // Passo 7: Processar Resposta do PagBank
        const orderResult = pagbankResponse.data;
        logToFile(`RESPOSTA DE SUCESSO (Pedido: ${orderReferenceId}):\n${JSON.stringify(orderResult, null, 2)}`);

        const purchaseSummary = processedItems.map(item => `<li>${item.quantity}x ${item.name}</li>`).join('');
        
        if (paymentMethod === 'CREDIT_CARD') {
            const charge = orderResult.charges[0]; 
            console.log(`[RESPOSTA] PagBank respondeu com Status: ${charge.status}`);

            if (charge.status === 'PAID' || charge.status === 'AUTHORIZED') {
                // SUCESSO! Envia e-mails
                const emailHtmlCliente = `<h1>Pagamento Aprovado!</h1><p>Olá ${customer.name}, seu voucher para a Observação Noturna foi confirmado!</p><p><strong>ID da Reserva:</strong> ${orderResult.id}</p><ul>${purchaseSummary}</ul><p><strong>Valor:</strong> R$ ${(totalAmount / 100).toFixed(2)}</p><p>Obrigado!</p>`;
                await sendEmail(customerEmail, "Seu Voucher foi Confirmado!", emailHtmlCliente);
                const emailHtmlAdmin = `<h1>Nova Venda (Cartão de Crédito)!</h1><p><strong>ID da Reserva:</strong> ${orderResult.id}</p><p><strong>Cliente:</strong> ${customer.name} (${customer.email})</p><ul>${purchaseSummary}</ul><p><strong>Valor:</strong> R$ ${(totalAmount / 100).toFixed(2)}</p>`;
                await sendEmail(process.env.EMAIL_ADMIN, "Nova Venda de Voucher (Cartão)!", emailHtmlAdmin);
                
                res.status(200).json({ orderId: orderResult.id, status: charge.status });
            } else {
                throw new Error(`Cartão recusado: ${charge.payment_response.message}`);
            }
        } 
        
        else if (paymentMethod === 'PIX') {
            const qrCode = orderResult.qr_codes[0]; 
            console.log(`[RESPOSTA] PagBank respondeu com QR Code ID: ${qrCode.id}`);
            
            const emailHtmlAdminPix = `<h1>Novo PIX Gerado (Aguardando Pagamento)</h1><p>Um cliente gerou um PIX e está na tela de pagamento.</p><p><strong>ID do Pedido:</strong> ${orderResult.id}</p><p><strong>Cliente:</strong> ${customer.name} (${customer.email})</p><p><strong>Valor:</strong> R$ ${(totalAmount / 100).toFixed(2)}</p>`;
            await sendEmail(process.env.EMAIL_ADMIN, "Novo PIX Gerado (Aguardando Pagamento)", emailHtmlAdminPix);
            
            res.status(200).json({
                orderId: orderResult.id,
                status: 'PENDING', 
                qrCodeImage: qrCode.links.find(link => link.media === 'image/png').href,
                qrCodeText: qrCode.text,
            });
        }

    } catch (error) {
        console.error('\n--- ERRO AO PROCESSAR PAGAMENTO ---');
        let errorData = {};
        if (error.response) {
            console.error('Status:', error.response.status);
            console.error('Data:', JSON.stringify(error.response.data, null, 2));
            errorData = error.response.data;
        } else {
            console.error('Erro (Interno):', error.message);
            errorData = { error: error.message };
        }
        
        const errorLog = `PAYLOAD DE ENVIO (Pedido: ${orderReferenceId}):\n${JSON.stringify(orderPayload, null, 2)}\n\n` +
                         `RESPOSTA DE ERRO (Pedido: ${orderReferenceId}):\n${JSON.stringify(errorData, null, 2)}`;
        logToFile(errorLog);

        const emailHtmlAdminError = `<h1>ALERTA: Falha no Pagamento!</h1><p>Um cliente tentou pagar, mas falhou.</p><p><strong>Cliente:</strong> ${customerName} (${customerEmail})</p><p><strong>Erro:</strong> ${JSON.stringify(errorData, null, 2)}</p>`;
        await sendEmail(process.env.EMAIL_ADMIN, "ALERTA: Falha de Pagamento no Checkout", emailHtmlAdminError);

        const pgError = errorData.error_messages?.[0];
        const errorMsg = pgError ? `[${pgError.code}] ${pgError.description}` : (error.message || 'Erro desconhecido do PagBank.');
        
        res.status(400).json({ error: errorMsg });
    }
});


// ==================================================================
// ROTA DO WEBHOOK: /api/webhook-pagbank
// ==================================================================
// REMOVEMOS o 'webhookAuth' daqui. Agora é uma rota aberta.
app.post('/api/webhook-pagbank', express.json(), async (req, res) => {
    const notification = req.body;
    
    console.log('\n--- WEBHOOK RECEBIDO ---');
    console.log(JSON.stringify(notification, null, 2));
    logToFile(`WEBHOOK RECEBIDO:\n${JSON.stringify(notification, null, 2)}`);

    try {
        // Verificamos se é uma notificação de "cobrança paga" (PIX ou Cartão)
        if (notification.type === 'charge.paid') {
            const charge = notification.data;
            
            // É um PIX PAGO!
            if (charge.payment_method.type === 'PIX') {
                console.log(`[WEBHOOK] PIX Pago! ID do Pedido: ${charge.order_id}`);
                
                const customer = charge.customer;
                const totalAmount = charge.amount.value;
                const purchaseSummary = charge.items.map(item => `<li>${item.quantity}x ${item.name}</li>`).join('');

                // Envia e-mail de confirmação para o cliente
                const emailHtmlCliente = `<h1>Pagamento Aprovado!</h1><p>Olá ${customer.name}, seu pagamento via PIX foi confirmado!</p><p><strong>ID da Reserva:</strong> ${charge.order_id}</p><p><strong>Itens:</strong></p><ul>${purchaseSummary}</ul><p><strong>Valor:</strong> R$ ${(totalAmount / 100).toFixed(2)}</p><p>Obrigado!</p>`;
                await sendEmail(customer.email, "Seu Voucher (PIX) foi Confirmado!", emailHtmlCliente);

                // Envia e-mail de notificação para o Admin
                const emailHtmlAdmin = `<h1>Nova Venda (PIX Confirmado)!</h1><p><strong>ID da Reserva:</strong> ${charge.order_id}</p><p><strong>Cliente:</strong> ${customer.name} (${customer.email})</p><p><strong>Valor:</strong> R$ ${(totalAmount / 100).toFixed(2)}</p>`;
                await sendEmail(process.env.EMAIL_ADMIN, "Nova Venda de Voucher (PIX Confirmado)!", emailHtmlAdmin);
            }
        }
        
        res.status(200).send();

    } catch (error) {
        console.error('[WEBHOOK ERRO]', error.message);
        logToFile(`ERRO NO WEBHOOK: ${error.message}`);
        res.status(200).send();
    }
});


app.listen(port, () => {
    console.log(`Servidor back-end rodando em http://localhost:${port}`);
});