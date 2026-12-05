jest.mock('../../src/modules/orders-core/transport/shared',()=>({sendError:jest.fn((reply:any,e:any)=>reply.code(e.statusCode).send({error:'Access denied'}))}));
import {receivingError} from '../../src/modules/orders-core/receiving/errors';
test.each([{code:'P2010',meta:{code:'42501'},message:'private SQL'},{code:'ECONNREFUSED'},Error('internal exception')])('infrastructure failures never become an empty incident queue',e=>{
 const reply:any={request:{id:'request-correlation'},code:jest.fn().mockReturnThis(),send:jest.fn()};receivingError(reply,e);
 expect(reply.code).toHaveBeenCalledWith(503);expect(reply.send).toHaveBeenCalledWith(expect.objectContaining({code:'WAREHOUSE_RECEIVING_UNAVAILABLE',requestId:'request-correlation'}));expect(JSON.stringify(reply.send.mock.calls)).not.toMatch(/private SQL|internal exception|items/);
});
test('authorization denial remains denied',()=>{const reply:any={request:{id:'one'},code:jest.fn().mockReturnThis(),send:jest.fn()};receivingError(reply,{statusCode:403});expect(reply.code).toHaveBeenCalledWith(403);});
