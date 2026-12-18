import {campaignRevisionOperationIdValid} from './campaign-revision-write-contract.mjs';
import {validCampaignRevisionInspectId} from './campaign-approval-inspection-contract.mjs';
import {captureOwnerTestRequest, ownerTestOperation, ownerTestPayload, readOwnerTestReceipt, ownerTestInspectOperation, readOwnerTestStatus} from './owner-test-contract.mjs';
import {campaignRevisionFixtureEnabled} from './intake/operational-campaign-revision-fixture.mjs';
import {revisionJson} from './campaign-revision-http.mjs';
import {readOperationalSessionCookie, inspectCampaignRevisionHttp} from './campaign-revision-http-inspection.mjs';
import {writeCampaignRevisionHttp} from './campaign-revision-http-write.mjs';
import {MANUAL_UNSUBSCRIBE_UNCONFIRMED,InvalidIntakeRequest,validateManualConfirmation,validateOneClick} from './intake/protocol.mjs';
// Dedicated application adapter. No database, authority or scope handles are
// imported here; the authenticated FD7 owner decides every domain operation.
import {randomUUID,createHash} from "node:crypto";
import express from "express";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import {ownerLoginLimitOptions} from "./owner-login-limit.mjs";
import { requestOperationalDomainOperation } from "./intake/operational-domain-channel.mjs";

export function createOperationalApplication(options) {
  return application(options,false);
}

// Separate build entry. No request header or process setting opts the regular
// application into inspection. FD7 independently enforces the selected scope.
export function createRevisionInspectionApplication(options) {
  return application(options,true);
}

const revisionWrites = '/api/campaigns/:campaign/revision-operations/:operationId';
const validAuthOperationId = value =>
  typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);

function sessionCookie(req) {
  const value = readOperationalSessionCookie(req.headers.cookie);
  if (value === null) throw new Error('Sessão inválida.');
  return value;
}

function authLimiter(options) {
  return rateLimit({...options,windowMs:900000, limit:30, standardHeaders:'draft-8', legacyHeaders:false,
    message:{error:'Muitas tentativas. Tente novamente mais tarde.'}});
}

function authRoute(operation, {appUrl, requestDomain, queueDepth, ownerLogin = false, ownerLogout = false}) {
  return async (req, res) => {
    if (queueDepth() >= 32) return res.status(503).json({error:'Autenticação indisponível.'});
    const supplied = req.headers['x-posta-operation-id'];
    // The owner entries replay by the caller's UUID; never invent one there.
    const operationId = supplied === undefined && !ownerLogin && !ownerLogout ? randomUUID() : supplied;
    if (!validAuthOperationId(operationId)) return res.status(400).json({error:'Operação inválida.'});
    if (ownerLogin && req.headers.cookie !== undefined) return res.status(400).json({error:'Sessão inválida.'});
    let session;
    try { session = sessionCookie(req); }
    catch { return res.status(400).json({error:'Sessão inválida.'}); }
    if (Buffer.byteLength(session) > 4096) return res.status(400).json({error:'Sessão inválida.'});
    if (ownerLogout && !/^[a-f0-9]{64}$/.test(session)) return res.status(401).json({error:'Sessão indisponível.'});
    const payload = req.body ?? {};
    const fields = operation === 'auth.login' ? ['email','password'] : [];
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
        Object.keys(payload).length !== fields.length || Object.keys(payload).some(key => !fields.includes(key)) ||
        (ownerLogin && fields.some(key => typeof payload[key] !== 'string')))
      return res.status(400).json({error:'Pedido inválido.'});
    res.set('X-Posta-Operation-Id', operationId);
    try {
      const response = await requestDomain({operation,operationId,session,payload});
      // A terminal 401 on owner logout means the session is already invalid:
      // clear the cookie so the client stops presenting it.
      if (ownerLogout && response.status === 401)
        res.clearCookie('posta_session',{httpOnly:true,sameSite:'strict',secure:appUrl.startsWith('https://'),path:'/'});
      if (response.status !== 200)
        return res.status(response.status).json({error:response.status === 401 ? 'Autenticação recusada.' : 'Autenticação indisponível.'});
      const result = response.result;
      if (operation === 'auth.inspect') {
        if (!result || result.demoAvailable !== false || result.registrationAvailable !== false) throw new Error('session unavailable');
        const user = result.user === null ? null : Object.fromEntries(['id','name','email','tenant','demo','workspace'].map(key => [key,result.user[key]]));
        return res.json({user,demoAvailable:false,registrationAvailable:false});
      }
      if (result?.ok !== true) throw new Error('authentication unavailable');
      const options = {httpOnly:true,sameSite:'strict',secure:appUrl.startsWith('https://'),path:'/'};
      if (operation === 'auth.login') {
        const cookie = result.cookie;
        const now = Date.now();
        if (!cookie || typeof cookie.token !== 'string' || !/^[a-f0-9]{64}$/.test(cookie.token) ||
            !Number.isSafeInteger(cookie.expiresAt) || cookie.expiresAt <= now ||
            (ownerLogin && (Object.keys(result).length !== 2 || Object.keys(cookie).length !== 2)))
          throw new Error('cookie unavailable');
        res.cookie('posta_session',cookie.token,{...options,maxAge:Math.min(7*86400000,cookie.expiresAt-now)});
      } else res.clearCookie('posta_session',options);
      return res.json({ok:true});
    } catch { return res.status(503).json({error:'Autenticação indisponível.'}); }
  };
}

function revisionWriteRoute(requestDomain, queueDepth) {
  return async (req, res) => {
    const {campaign, operationId} = req.params;
    const result = await writeCampaignRevisionHttp({campaign, operationId,
      session:readOperationalSessionCookie(req.headers.cookie), body:req.body,
      queued:queueDepth(), requestDomain});
    if (result.operationId) res.set('X-Posta-Operation-Id', result.operationId);
    return res.status(result.status).json(result.body);
  };
}

function selectedApplication({channel, appUrl}, register) {
  const url = new URL(appUrl);
  const localHttp = url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname);
  if (url.origin !== appUrl || (url.protocol !== 'https:' && !localHttp))
    throw new Error('application configuration unavailable');
  const app = express();
  app.disable('x-powered-by');
  app.enable('case sensitive routing');
  app.enable('strict routing');
  app.use(helmet());
  app.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  let queued = 0;
  let tail = Promise.resolve();
  function enqueue(request) {
    queued++;
    const work = tail.then(() => requestOperationalDomainOperation(channel, request));
    tail = work.catch(() => {});
    return work.finally(() => { queued--; });
  }
  function checkOrigin(req, res, next) {
    if ((req.headers.origin && req.headers.origin !== url.origin) ||
        (!req.headers.origin && req.headers['x-posta-request'] !== '1'))
      return res.status(403).json({error:'Origem inválida.'});
    next();
  }
  register(app, {appUrl, requestDomain:enqueue, queueDepth:() => queued, checkOrigin});
  app.use((_req, res) => res.status(503).json({error:'Operação indisponível.'}));
  app.use((error, _req, res, _next) =>
    res.status(error.type === 'entity.too.large' ? 413 : 400).json({error:'Pedido inválido.'}));
  return app;
}

// Selected application entry only. FD7 still owns the authenticated grant,
// session and scope. The regular application never selects these routes here.
export function createOwnerRevisionWriteApplication(options) {
  return selectedApplication(options, (app, {checkOrigin, requestDomain, queueDepth}) => {
    app.use('/api', rateLimit({windowMs:60000, limit:300, standardHeaders:'draft-8', legacyHeaders:false}));
    app.post(revisionWrites, checkOrigin, revisionJson(8192), revisionWriteRoute(requestDomain, queueDepth));
  });
}

export function createOwnerLoginApplication(options) {
  return selectedApplication(options, (app, context) => {
    app.post('/api/auth/login', (req, res, next) => {
      const operationId = req.headers['x-posta-operation-id'];
      if (validAuthOperationId(operationId)) res.set('X-Posta-Operation-Id', operationId);
      next();
    }, authLimiter(ownerLoginLimitOptions(options.limitFixture)),
    (_error,_req,res,_next) => res.status(503).json({error:'Autenticação indisponível.'}),
    context.checkOrigin, revisionJson(8192),
    authRoute('auth.login', {...context, ownerLogin:true}));
  });
}

// V5 owner logout entry. FD7 owns the per-operation grant and the revocation;
// the cookie is cleared only after the coordinator confirms it.
export function createOwnerLogoutApplication(options) {
  return selectedApplication(options, (app, context) => {
    app.post('/api/auth/logout', (req, res, next) => {
      const operationId = req.headers['x-posta-operation-id'];
      if (validAuthOperationId(operationId)) res.set('X-Posta-Operation-Id', operationId);
      next();
    }, authLimiter(), context.checkOrigin, revisionJson(1024),
    authRoute('auth.logout', {...context, ownerLogout:true}));
  });
}

function application({ channel, appUrl }, inspectionOnly) {
	const origin = new URL(appUrl).origin;
	if (
		origin !== appUrl ||
		!["https:", "http:"].includes(new URL(appUrl).protocol)
	)
		throw new Error("application configuration unavailable");
	const app = express();
	app.disable("x-powered-by");
	app.use(helmet());
	app.use(
		"/api",
		rateLimit({
			windowMs: 60000,
			limit: 300,
			standardHeaders: "draft-8",
			legacyHeaders: false,
		}),
	);
  const unsubscribePage=(message,form='')=>`<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Preferências de email · Posta</title><body><main><h1>Preferências de email</h1><p>${message}</p>${form}</main></body></html>`;
  app.use('/u',(_req,res,next)=>{res.set('Cache-Control','no-store');res.set('Referrer-Policy','no-referrer');next();});
  app.get('/u/:token',async(req,res)=>{
    if(queued>=32)return res.status(503).send(unsubscribePage('Consulta indisponível. Tente novamente.'));
    try{
      const response=await enqueueDomain({operation:'intake.unsubscribe.inspect',operationId:randomUUID(),session:'',payload:{token:req.params.token}});
      if(response.status!==200)return res.status(response.status).send(unsubscribePage('Consulta indisponível. Tente novamente.'));
      if(response.result?.found!==true)return res.status(404).send(unsubscribePage('Link não encontrado.'));
      return res.send(unsubscribePage('Deseja deixar de receber estes emails?','<form method="post"><button type="submit">Confirmar cancelamento de inscrição</button></form>'));
    }catch{return res.status(503).send(unsubscribePage('Consulta indisponível. Tente novamente.'));}
  });
  const unsubscribePost=oneClick=>async(req,res)=>{
    try{if(oneClick)await validateOneClick(req.headers['content-type'],req.body);else validateManualConfirmation(req.headers['content-type'],req.body);}
    catch(error){return res.sendStatus(error instanceof InvalidIntakeRequest?400:503);}
    // No persistence/barrier capability exists in this application composition
    // yet. A syntactically valid POST is never described as accepted/applied.
    if(res.destroyed||res.writableEnded)return;
    return res.status(503).send(oneClick ? unsubscribePage('Descadastro indisponível. Tente novamente.') : MANUAL_UNSUBSCRIBE_UNCONFIRMED);
  };
  app.post('/u/:token',express.raw({type:()=>true,limit:16384,inflate:false}),unsubscribePost(false));
  app.post('/u/:token/one-click',express.raw({type:()=>true,limit:16384,inflate:false}),unsubscribePost(true));
	app.use((req, res, next) => {
		res.set("Cache-Control", "no-store");
		if (
			!["GET", "HEAD", "OPTIONS"].includes(req.method) &&
			((req.headers.origin && req.headers.origin !== origin) ||
				(!req.headers.origin && req.headers["x-posta-request"] !== "1"))
		)
			return res.status(403).json({ error: "Origem inválida." });
		next();
	});
  const ownerTestPath = '/api/campaigns/:campaign/send-test';
  app.post(ownerTestPath, revisionJson(8192));
  const revisionFixture = !inspectionOnly && campaignRevisionFixtureEnabled();
  if (revisionFixture) app.post(revisionWrites, revisionJson(8192));
	app.use(express.json({ limit: "8kb", strict: true }));
	let queued = 0;
	let tail = Promise.resolve();
  const enqueueDomain = (request) => {
    queued += 1;
    const work=tail.then(()=>requestOperationalDomainOperation(channel,request));
    tail=work.catch(()=>{});
    return work.finally(()=>{queued-=1;});
  };
  app.post(ownerTestPath, async (req, res) => {
    const unavailable = {error:'Teste indisponível ou pendente de reconciliação.'};
    if (queued >= 32) return res.status(503).json(unavailable);
    let request;
    try {
      const session = sessionCookie(req);
      if (!session) return res.status(401).json({error:'Sessão indisponível.'});
      request = captureOwnerTestRequest({
        operation:ownerTestOperation, operationId:req.headers['x-posta-operation-id'] ?? randomUUID(),
        session, payload:ownerTestPayload(req.params.campaign, req.body),
      });
    } catch { return res.status(400).json({error:'Pedido inválido.'}); }
    res.set('X-Posta-Operation-Id', request.operationId);
    try {
      const response = await enqueueDomain(request);
      if (response.status !== 200) {
        const messages = {
          400:'Confira o rascunho, o email e o consentimento do proprietário.',
          401:'Sessão indisponível.', 403:'Teste indisponível para esta conta.',
          404:'Campanha não encontrada.', 409:'Confira o estado do rascunho e os testes anteriores.',
        };
        if (Object.hasOwn(messages,response.status)) return res.status(response.status).json({error:messages[response.status]});
        return res.status(503).json(unavailable);
      }
      const receipt = readOwnerTestReceipt(request, response.result);
      return res.status(201).json(receipt);
    } catch { return res.status(503).json(unavailable); }
  });
  app.get(ownerTestPath+'/:operationId', async (req,res) => {
    const {campaign,operationId}=req.params;
    const unavailable={error:'Resultado indisponível. Não repita o envio.'};
    if (queued>=32) return res.status(503).json(unavailable);
    if (!validCampaignRevisionInspectId(campaign)||!campaignRevisionOperationIdValid(operationId))
      return res.status(400).json({error:'Operação inválida.'});
    const session=readOperationalSessionCookie(req.headers.cookie);
    if (session===null) return res.status(400).json({error:'Sessão inválida.'});
    if (!session || Buffer.byteLength(session)>4096) return res.status(401).json({error:'Sessão indisponível.'});
    const request={operation:ownerTestInspectOperation,operationId,session,payload:{campaign}};
    try {
      const response=await enqueueDomain(request);
      if (response.status!==200)
        return res.status([400,401,403,404].includes(response.status)?response.status:503).json(unavailable);
      return res.json(readOwnerTestStatus(request,response.result));
    } catch { return res.status(503).json(unavailable); }
  });
  const authContext = {appUrl, requestDomain:enqueueDomain, queueDepth:() => queued};
  const limitAuth = authLimiter();
  app.get('/api/session',authRoute('auth.inspect',authContext));
  app.post('/api/auth/login',limitAuth,authRoute('auth.login',authContext));
  app.post('/api/auth/logout',limitAuth,authRoute('auth.logout',authContext));
  for(const action of ['pause','resume','cancel'])app.post(`/api/campaigns/:campaign/${action}`,async(req,res)=>{
    if(queued>=32)return res.status(503).json({error:'Fila indisponível.'});
    const campaign=req.params.campaign,operationId=req.headers['x-posta-operation-id']??randomUUID(),body=req.body??{};
    if(!/^[A-Za-z0-9._:-]{1,128}$/.test(campaign)||typeof operationId!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(operationId))return res.status(400).json({error:'Operação inválida.'});
    const fields=action==='pause'?['expectedVersion']:['confirmName','expectedVersion'];
    if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some(key=>!fields.includes(key))||(action!=='pause'&&typeof body.confirmName!=='string'))return res.status(400).json({error:'Pedido inválido.'});
    let session;try{session=sessionCookie(req);}catch{return res.status(400).json({error:'Sessão inválida.'});}
    if(!session||Buffer.byteLength(session)>4096)return res.status(401).json({error:'Sessão indisponível.'});
    res.set('X-Posta-Operation-Id',operationId);
    try{
      const response=await enqueueDomain({operation:'queue.control',operationId,session,payload:{campaign,action,confirmName:body.confirmName??null,expectedVersion:body.expectedVersion??null}});
      if(response.status!==200)return res.status(response.status).json(response.result);
      const result=response.result;
      if(result?.protocol!=='POSTA_QUEUE_RESULT_V1'||result.operationId!==operationId||!Number.isSafeInteger(result.bytes)||result.bytes<1||!/^[a-f0-9]{64}$/.test(result.digest))throw new Error('queue result unavailable');
      const chunks=[];let offset=0;
      while(offset<result.bytes){
        const page=await enqueueDomain({operation:'queue.result',operationId,session,payload:{campaign,digest:result.digest,offset}});
        if(page.status!==200)return res.status(page.status).json(page.result);
        const row=page.result,bytes=Buffer.from(row.chunk??'','base64'),end=Math.min(offset+2048,result.bytes);
        if(row.digest!==result.digest||row.bytes!==result.bytes||row.offset!==offset||bytes.length!==end-offset||row.nextOffset!==(end===result.bytes?null:end)||bytes.toString('base64')!==row.chunk)throw new Error('queue result unavailable');
        chunks.push(bytes);offset=end;
      }
      const bytes=Buffer.concat(chunks);
      if(createHash('sha256').update(bytes).digest('hex')!==result.digest)throw new Error('queue result unavailable');
      res.set('X-Posta-Queue-Version',String(result.version));
      return res.json(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)));
    }catch{return res.status(503).json({error:'Resultado da fila indisponível. Consulte com a mesma intenção.'});}
  });
  if (revisionFixture || inspectionOnly) {
    app.get('/api/campaigns/:campaign/revisions/:revision', async (req, res) => {
      const {campaign, revision} = req.params;
      const result=await inspectCampaignRevisionHttp({campaign,revision,
        session:readOperationalSessionCookie(req.headers.cookie),queued,requestDomain:enqueueDomain});
      return res.status(result.status).json(result.body);
    });
  }
  if (revisionFixture) {
    app.post(revisionWrites, revisionWriteRoute(enqueueDomain, () => queued));
  }
  app.get('/api/campaigns/:campaign/report',async(req,res)=>{
    if(queued>=32)return res.status(503).json({error:'Relatório indisponível.'});
    if(!/^[A-Za-z0-9._:-]{1,128}$/.test(req.params.campaign))return res.status(400).json({error:'Campanha inválida.'});
    let session;try{session=sessionCookie(req);}catch{return res.status(400).json({error:'Sessão inválida.'});}
    if(!session||Buffer.byteLength(session)>4096)return res.status(401).json({error:'Sessão indisponível.'});
    try{
      const response=await enqueueDomain({operation:'queue.report',operationId:randomUUID(),session,payload:{campaign:req.params.campaign}});
      return res.status(response.status).json(response.result);
    }catch{return res.status(503).json({error:'Relatório indisponível.'});}
  });
	const route = (operation) => async (req, res) => {
    const schedule = operation.startsWith("schedule.");
    const entity = schedule ? req.params.campaign : req.params.contact;
		if (queued >= 32)
			return res.status(503).json({ error: "Operação indisponível." });
		const operationId = req.params.operationId;
		if (
			!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
				operationId,
			) ||
			!/^[A-Za-z0-9._:-]{1,128}$/.test(entity)
		)
			return res.status(400).json({ error: "Operação inválida." });
		let session;
		try {
			const cookie = req.headers.cookie
				?.split(";")
				.map((value) => value.trim())
				.find((value) => value.startsWith("posta_session="));
			session = cookie
				? decodeURIComponent(cookie.slice("posta_session=".length))
				: "";
		} catch {
			return res.status(400).json({ error: "Sessão inválida." });
		}
		if (!session || Buffer.byteLength(session) > 4096)
			return res.status(401).json({ error: "Sessão indisponível." });
		const body = req.body ?? {};
		if (
			!body ||
			typeof body !== "object" ||
			Array.isArray(body) ||
			((operation === "consent.inspect" || operation === "consent.close" || operation === "schedule.inspect") && Object.keys(body).length)
		)
			return res.status(400).json({ error: "Operação inválida." });
		if (
			operation === "consent.submit" &&
			Object.keys(body).some(
				(key) => !["purpose", "evidence", "consentConfirmed"].includes(key),
			)
		)
			return res.status(400).json({ error: "Operação inválida." });
    if (schedule && operation !== "schedule.inspect") {
      const expected = body.action === "create" ? ["action", "revision", "dueAt", "mode"] : ["action", "intentId"];
      if (!["create", "cancel"].includes(body.action) || Object.keys(body).length !== expected.length || Object.keys(body).some(key=>!expected.includes(key))) return res.status(400).json({ error: "Operação inválida." });
    }
		const payload = schedule
      ? { campaign: entity, ...(operation === "schedule.inspect" ? {} : { request: body }) }
      : { ...body, contact: entity };
    const work=enqueueDomain({operation,operationId,session,payload});
		try {
			const result = await work;
			res.status(result.status).json(result.result);
		} catch {
			res.status(503).json({ error: "Operação indisponível." });
		}
	};
	const path = "/api/contacts/:contact/consent-operations/:operationId";
	app.post(path, route("consent.submit"));
	app.get(path, route("consent.inspect"));
	app.post(`${path}/close`, route("consent.close"));
	const schedulePath = "/api/campaigns/:campaign/schedule-operations/:operationId";
  app.post(schedulePath, route("schedule.submit"));
  app.get(schedulePath, route("schedule.inspect"));
  app.post(`${schedulePath}/close`, route("schedule.close"));
  app.use("/api", (_req, res) =>
		res.status(503).json({ error: "Operação indisponível." }),
	);
	app.use((error, _req, res, _next) =>
		res
			.status(error.type === "entity.too.large" ? 413 : 400)
			.json({ error: "Pedido inválido." }),
	);
	return app;
}
